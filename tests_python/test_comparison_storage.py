import copy
import gzip
import hashlib
import json
import unittest

from tests_python.test_canonical_and_diff import extraction
from timetable_verification.canonical import canonical_json_bytes, content_sha256
from timetable_verification.comparison_storage import comparison_summary, prepare_comparison
from timetable_verification.diff import compare_extractions


class ComparisonStorageTest(unittest.TestCase):
    def test_archives_preserve_full_evidence_and_decisions(self):
        original = extraction()
        renamed = extraction('06:10', 'New route')
        renamed['routes'][0]['directions'][0]['name'] = 'New terminus'
        missing = copy.deepcopy(original)
        missing['routes'][0]['directions'][0]['services'][0]['trips'][0]['times'].pop()
        for previous, current in [(None, original), (original, original), (original, renamed),
                                  (original, missing), (missing, original),
                                  ({'routes': [], 'parse_error': 'header missing'}, original)]:
            expected = compare_extractions(previous, current)
            summary, evidence = prepare_comparison(previous, current, compressed=True)
            self.assertEqual(summary, comparison_summary(expected))
            archived = evidence.archive(summary)
            self.assertEqual(json.loads(gzip.decompress(archived)), expected)
            self.assertEqual(evidence.archive(summary), archived)
            for flag in ['source_reappeared_after_withdrawal', 'pdf_bytes_changed_content_unchanged']:
                amended = {**summary, flag: True, 'has_changes': True}
                self.assertEqual(json.loads(gzip.decompress(evidence.archive(amended))),
                                 {**expected, flag: True, 'has_changes': True})

    def test_feature_off_retains_legacy_representation(self):
        previous, current = extraction(), extraction('07:00')
        comparison, archive = prepare_comparison(previous, current, compressed=False)
        self.assertIsNone(archive)
        self.assertEqual(comparison, compare_extractions(previous, current))

    def test_incremental_hash_is_byte_equivalent_including_unicode(self):
        value = extraction(route_name='Café – City')
        self.assertEqual(content_sha256(value), hashlib.sha256(canonical_json_bytes(value)).hexdigest())

    def test_summary_does_not_grow_with_cell_descriptions(self):
        current = extraction()
        service = current['routes'][0]['directions'][0]['services'][0]
        service['trips'] = [copy.deepcopy(service['trips'][0]) for _ in range(3000)]
        summary, evidence = prepare_comparison(None, current, compressed=True)
        self.assertLess(len(json.dumps(summary).encode()), 4096)
        self.assertNotIn('added_times', summary)
        details = json.loads(gzip.decompress(evidence.archive(summary)))
        self.assertEqual(len(details['added_times']), 6000)
        self.assertEqual(details, compare_extractions(None, current))
