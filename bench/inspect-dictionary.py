"""Validate a locked source ZIP outside the timed import path."""
import json
import re
import sys
import zipfile


def image_dimensions(data):
    if data.startswith(b'RIFF') and data[8:12] == b'WEBP':
        offset = 12
        while offset + 8 <= len(data):
            kind = data[offset:offset + 4]
            size = int.from_bytes(data[offset + 4:offset + 8], 'little')
            chunk = data[offset + 8:offset + 8 + size]
            if kind == b'VP8X' and len(chunk) >= 10:
                return [int.from_bytes(chunk[4:7], 'little') + 1, int.from_bytes(chunk[7:10], 'little') + 1]
            if kind == b'VP8 ' and len(chunk) >= 10 and chunk[3:6] == b'\x9d\x01\x2a':
                return [int.from_bytes(chunk[6:8], 'little') & 0x3fff, int.from_bytes(chunk[8:10], 'little') & 0x3fff]
            if kind == b'VP8L' and len(chunk) >= 5 and chunk[0] == 0x2f:
                return [1 + chunk[1] + ((chunk[2] & 0x3f) << 8),
                        1 + ((chunk[2] >> 6) | (chunk[3] << 2) | ((chunk[4] & 0x0f) << 10))]
            offset += 8 + size + (size & 1)
    if data.startswith(b'\x89PNG\r\n\x1a\n') and len(data) >= 24:
        return [int.from_bytes(data[16:20], 'big'), int.from_bytes(data[20:24], 'big')]
    if data.startswith((b'GIF87a', b'GIF89a')) and len(data) >= 10:
        return [int.from_bytes(data[6:8], 'little'), int.from_bytes(data[8:10], 'little')]
    if data.startswith(b'BM') and len(data) >= 26:
        return [int.from_bytes(data[18:22], 'little'), abs(int.from_bytes(data[22:26], 'little', signed=True))]
    if data.startswith(b'\xff\xd8'):
        sof_markers = {0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf}
        offset = 2
        while offset + 4 <= len(data):
            if data[offset] != 0xff:
                offset += 1
                continue
            marker = data[offset + 1]
            offset += 2
            if marker in {0x01, 0xd8, 0xd9} or 0xd0 <= marker <= 0xd7:
                continue
            if offset + 2 > len(data):
                break
            length = int.from_bytes(data[offset:offset + 2], 'big')
            if length < 2 or offset + length > len(data):
                break
            if marker in sof_markers and length >= 7:
                return [int.from_bytes(data[offset + 5:offset + 7], 'big'),
                        int.from_bytes(data[offset + 3:offset + 5], 'big')]
            offset += length
    return None


archive, *probes = sys.argv[1:]
if not probes:
    raise ValueError('At least one expected expression is required')
with zipfile.ZipFile(archive) as dictionary:
    names = dictionary.namelist()
    if len(set(names)) != len(names):
        raise ValueError('Duplicate ZIP members')
    index = json.loads(dictionary.read('index.json'))
    if index.get('format') != 3:
        raise ValueError('Only Yomitan format 3 is qualified')
    term_count = 0
    definition_records = {probe: [] for probe in probes}
    for name in names:
        if re.fullmatch(r'term_bank_[0-9]+\.json', name):
            rows = json.loads(dictionary.read(name))
            if not isinstance(rows, list) or any(not isinstance(row, list) or len(row) != 8 for row in rows):
                raise ValueError('Malformed term bank')
            term_count += len(rows)
            for row in rows:
                expression, reading, _, _, _, glossary, _, _ = row
                if expression in definition_records:
                    definition_records[expression].append({'reading': reading, 'glossary': glossary})
    found_probes = {term for term, records in definition_records.items() if records}
    if not term_count or found_probes != set(probes):
        raise ValueError('Source has no terms or verification expression')
    image_paths = set()
    def collect_images(value):
        if isinstance(value, list):
            for item in value:
                collect_images(item)
        elif isinstance(value, dict):
            if (value.get('type') == 'image' or value.get('tag') == 'img') and isinstance(value.get('path'), str):
                image_paths.add(value['path'])
            collect_images(value.get('content'))
    for records in definition_records.values():
        for record in records:
            collect_images(record['glossary'])
    image_dimensions_by_path = {}
    for image_path in sorted(image_paths):
        if image_path not in names:
            raise ValueError(f'Missing glossary image {image_path}')
        dimensions = image_dimensions(dictionary.read(image_path))
        if dimensions is None or min(dimensions) <= 0:
            raise ValueError(f'Unsupported glossary image dimensions for {image_path}')
        image_dimensions_by_path[image_path] = dimensions
    print(json.dumps({'title': index['title'], 'revision': index['revision'], 'termCount': term_count,
                      'probeFound': found_probes == set(probes), 'probesFound': sorted(found_probes),
                      'definitionRecords': definition_records, 'imageDimensions': image_dimensions_by_path}))
