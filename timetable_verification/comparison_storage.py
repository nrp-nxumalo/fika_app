"""Compact decision data plus lossless, incrementally encoded review evidence."""
from __future__ import annotations

import gzip
import io
import json
import os

from .canonical import iter_scheduled_entries
from .diff import _entry_description, _structural_inventory, compare_extractions


DETAIL_FIELDS = frozenset({'added_times', 'removed_times', 'changed_times', 'structural_changes'})


def compression_enabled():
    return os.environ.get('TIMETABLE_COMPRESSED_COMPARISONS', '0') == '1'


def comparison_summary(comparison):
    summary = {k: v for k, v in comparison.items() if k not in DETAIL_FIELDS}
    if 'structural_changes' in comparison:
        summary['structural_changes'] = {
            k: {'changed': v['changed']} for k, v in comparison['structural_changes'].items()
        }
    return summary


class ComparisonEvidence:
    """Retain cell references, not thousands of expanded description objects.

    JSON is fed to gzip a field/cell at a time. The only serialized document
    retained in memory is the compressed archive used by the BYTEA write.
    """
    def __init__(self, previous, current):
        self.previous = dict(iter_scheduled_entries(previous or {}))
        self.current = dict(iter_scheduled_entries(current))
        self.added = sorted((k for k in self.current if k not in self.previous), key=repr)
        self.removed = sorted((k for k in self.previous if k not in self.current), key=repr)
        self.changed = sorted((k for k in self.current if k in self.previous and
                               self.previous[k].get('time') != self.current[k].get('time')), key=repr)
        before, after = _structural_inventory(previous), _structural_inventory(current)
        self.structure = {k: {'changed': before[k] != after[k],
                              'previous': before[k], 'current': after[k]} for k in before}
        self.summary = {
            'has_previous_version': previous is not None,
            'previous_scheduled_departure_count': len(self.previous),
            'current_scheduled_departure_count': len(self.current),
            'scheduled_departure_count_delta': len(self.current) - len(self.previous),
            'changed_time_count': len(self.changed), 'added_time_count': len(self.added),
            'removed_time_count': len(self.removed),
            'structural_changes': {k: {'changed': v['changed']} for k, v in self.structure.items()},
            'has_changes': previous is None or bool(self.added or self.removed or self.changed)
                or any(v['changed'] for v in self.structure.values()),
        }
        self.uncompressed_bytes = 0

    def archive(self, summary):
        """Include repository decision overrides in the preserved full detail."""
        output = io.BytesIO()
        encoder = json.JSONEncoder()
        self.uncompressed_bytes = 0
        with gzip.GzipFile(fileobj=output, mode='wb', compresslevel=1, mtime=0) as stream:
            def write(text):
                data = text.encode('utf-8')
                self.uncompressed_bytes += len(data)
                stream.write(data)

            def value(item):
                # Batch encoder fragments to avoid a gzip call per punctuation
                # token while bounding the temporary serialization buffer.
                buffer, size = [], 0
                for chunk in encoder.iterencode(item):
                    buffer.append(chunk)
                    size += len(chunk)
                    if size >= 16384:
                        write(''.join(buffer))
                        buffer, size = [], 0
                if buffer:
                    write(''.join(buffer))

            write('{')
            first = True
            for key, item in summary.items():
                if key in DETAIL_FIELDS:
                    continue
                if not first:
                    write(', ')
                first = False
                value(key)
                write(': ')
                value(item)
            for field, keys in [('changed_times', self.changed), ('added_times', self.added),
                                ('removed_times', self.removed)]:
                write(', ')
                value(field)
                write(': [')
                for index, key in enumerate(keys):
                    if index:
                        write(', ')
                    entry = _entry_description(key)
                    if field != 'added_times':
                        entry['previous_time'] = self.previous[key].get('time')
                    if field != 'removed_times':
                        entry['current_time'] = self.current[key].get('time')
                    value(entry)
                write(']')
            write(', "structural_changes": ')
            value(self.structure)
            write('}')
        return output.getvalue()


def prepare_comparison(previous, current, *, compressed):
    if not compressed:
        return compare_extractions(previous, current), None
    evidence = ComparisonEvidence(previous, current)
    return dict(evidence.summary), evidence
