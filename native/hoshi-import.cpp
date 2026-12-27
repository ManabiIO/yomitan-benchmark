// SPDX-License-Identifier: GPL-3.0-or-later
#include <charconv>
#include <chrono>
#include <cmath>
#include <filesystem>
#include <iomanip>
#include <iostream>
#include <stdexcept>
#include <string>
#include <string_view>
#include <thread>
#include <vector>

#include "hoshidicts/importer.hpp"
#include "hoshidicts/query.hpp"

namespace {
std::string json_string(std::string_view input) {
  constexpr char hex[] = "0123456789abcdef";
  std::string result = "\"";
  for (const unsigned char c : input) {
    if (c == '"' || c == '\\') {
      result += '\\';
      result += static_cast<char>(c);
    } else if (c < 0x20) {
      result += "\\u00";
      result += hex[c >> 4];
      result += hex[c & 0x0f];
    } else {
      result += static_cast<char>(c);
    }
  }
  result += '"';
  return result;
}

std::size_t parse_count(std::string_view input) {
  std::size_t count = 0;
  const auto [end, error] = std::from_chars(input.data(), input.data() + input.size(), count);
  if (error != std::errc{} || end != input.data() + input.size() || count == 0) {
    throw std::runtime_error("Expected term count must be a positive integer");
  }
  return count;
}

std::size_t parse_settle(std::string_view input) {
  std::size_t milliseconds = 0;
  const auto [end, error] = std::from_chars(input.data(), input.data() + input.size(), milliseconds);
  if (error != std::errc{} || end != input.data() + input.size() || milliseconds > 60'000) {
    throw std::runtime_error("Settle duration must be between 0 and 60000 milliseconds");
  }
  return milliseconds;
}

std::vector<TermResult> lookup(DictionaryQuery& query, const std::filesystem::path& path, const std::string& probe) {
  const auto utf8 = path.u8string();
  query.add_term_dict(std::string(utf8.begin(), utf8.end()));
  return query.query(probe);
}

void write_entries(const std::vector<TermResult>& matches, const std::string& expected_expression) {
  std::cout << '[';
  bool first_term = true;
  for (const auto& term : matches) {
    if (term.expression != expected_expression) continue;
    if (!first_term) std::cout << ',';
    first_term = false;
    std::cout << "{\"expression\":" << json_string(term.expression)
              << ",\"reading\":" << json_string(term.reading) << ",\"glossaries\":[";
    bool first_glossary = true;
    for (const auto& glossary : term.glossaries) {
      if (!first_glossary) std::cout << ',';
      first_glossary = false;
      std::cout << "{\"dictionary\":" << json_string(glossary.dict_name)
                << ",\"glossary\":" << json_string(glossary.glossary) << '}';
    }
    std::cout << "]}";
  }
  std::cout << ']';
}
}  // namespace

int main(int argc, char** argv) {
  try {
    if (argc == 5 && std::string_view(argv[1]) == "--verify-lookup") {
      DictionaryQuery query;
      const auto matches = lookup(query, std::filesystem::u8path(argv[2]), argv[3]);
      write_entries(matches, argv[4]);
      return 0;
    }
    if (argc != 7) {
      throw std::runtime_error("Usage: yomitan-benchmark-hoshi ARCHIVE EMPTY_OUTPUT EXPECTED_TERMS QUERY_TERM EXPECTED_EXPRESSION SETTLE_MS");
    }
    const std::filesystem::path archive = std::filesystem::u8path(argv[1]);
    const std::filesystem::path output = std::filesystem::u8path(argv[2]);
    const std::size_t expected_count = parse_count(argv[3]);
    const std::string probe = argv[4];
    const std::string expected_expression = argv[5];
    const std::size_t settle_ms = parse_settle(argv[6]);
    if (!std::filesystem::is_regular_file(archive)) {
      throw std::runtime_error("Dictionary archive is not a regular file");
    }
    if (!std::filesystem::is_directory(output) || !std::filesystem::is_empty(output)) {
      throw std::runtime_error("Import output must be an existing empty directory");
    }
    if (probe.empty() || expected_expression.empty()) {
      throw std::runtime_error("Query term and expected expression are required");
    }

    const auto settle_start = std::chrono::steady_clock::now();
    std::this_thread::sleep_for(std::chrono::milliseconds(settle_ms));
    const auto settle_end = std::chrono::steady_clock::now();
    const double settle_duration_ms = std::chrono::duration<double, std::milli>(settle_end - settle_start).count();

    // One monotonic clock, two endpoints: importer return, then the first
    // fully materialized query. No count checks, filesystem inspection or
    // verification lookup may warm the imported dictionary between them.
    const auto start = std::chrono::steady_clock::now();
    const auto result = dictionary_importer::import(argv[1], argv[2], false);
    const auto imported_at = std::chrono::steady_clock::now();

    if (!result.success || !result.summary.importSuccess.value_or(false)) {
      throw std::runtime_error("HoshiDicts import failed: " + result.error);
    }
    const auto dictionary_name = std::filesystem::u8path(result.title);
    if (dictionary_name.empty() || dictionary_name != dictionary_name.filename() ||
        dictionary_name == "." || dictionary_name == "..") {
      throw std::runtime_error("Imported dictionary title is not a single directory name");
    }
    const auto dictionary_path = output / dictionary_name;
    DictionaryQuery query;
    // The production query API materializes/decompresses all result glossaries
    // before returning. Loading the fresh dictionary belongs to this interval.
    const auto matches = lookup(query, dictionary_path, probe);
    const auto lookup_at = std::chrono::steady_clock::now();
    const double duration_ms = std::chrono::duration<double, std::milli>(imported_at - start).count();
    const double first_lookup_ms = std::chrono::duration<double, std::milli>(lookup_at - imported_at).count();
    const double import_and_first_lookup_ms = std::chrono::duration<double, std::milli>(lookup_at - start).count();

    // Inspect the already-returned data only after both endpoints are captured.
    if (!std::isfinite(duration_ms) || duration_ms <= 0 ||
        !std::isfinite(first_lookup_ms) || first_lookup_ms <= 0 ||
        !std::isfinite(import_and_first_lookup_ms) || import_and_first_lookup_ms <= duration_ms) {
      throw std::runtime_error("Invalid import or first-lookup duration");
    }
    if (result.summary.counts.terms.total != expected_count) {
      throw std::runtime_error("Imported term count differs from the source archive");
    }
    const auto persisted_path = std::filesystem::canonical(dictionary_path);
    const auto output_path = std::filesystem::canonical(output);
    if (persisted_path.parent_path() != output_path) {
      throw std::runtime_error("Imported dictionary is outside the sample directory");
    }
    bool verified = false;
    for (const auto& term : matches) {
      if (term.expression != expected_expression) continue;
      for (const auto& glossary : term.glossaries) {
        if (!glossary.glossary.empty()) verified = true;
      }
    }
    if (!verified) {
      throw std::runtime_error("Imported dictionary failed the persisted lookup check");
    }

    std::cout << std::setprecision(17)
              << "{\"durationMs\":" << duration_ms
              << ",\"settleDurationMs\":" << settle_duration_ms
              << ",\"firstLookupMs\":" << first_lookup_ms
              << ",\"importAndFirstLookupMs\":" << import_and_first_lookup_ms
              << ",\"termCount\":" << result.summary.counts.terms.total
              << ",\"verified\":true,\"queryMatches\":" << matches.size()
              << ",\"title\":" << json_string(result.title)
              << ",\"lookupEntries\":";
    write_entries(matches, expected_expression);
    std::cout << "}\n";
    return 0;
  } catch (const std::exception& error) {
    std::cerr << "HoshiDicts benchmark: " << error.what() << '\n';
    return 1;
  }
}
