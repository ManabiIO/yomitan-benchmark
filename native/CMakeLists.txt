cmake_minimum_required(VERSION 3.22)
project(yomitan_benchmark_native LANGUAGES C CXX)

if(NOT DEFINED HOSHIDICTS_SOURCE_DIR)
  message(FATAL_ERROR "Set HOSHIDICTS_SOURCE_DIR to the pinned hoshidicts checkout")
endif()

set(CMAKE_CXX_STANDARD 23)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(HOSHIDICTS_CLI OFF CACHE BOOL "" FORCE)
set(HOSHIDICTS_BENCHMARK OFF CACHE BOOL "" FORCE)
add_subdirectory("${HOSHIDICTS_SOURCE_DIR}" hoshidicts)

add_executable(yomitan-benchmark-hoshi hoshi-import.cpp)
target_link_libraries(yomitan-benchmark-hoshi PRIVATE hoshidicts)
