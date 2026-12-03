import base64
import copy
import io
import json
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

import pdfplumber

from timetable_verification.adapters import DiscoveredSource, MyCitiAdapter
from timetable_verification.adapters.base import ParseError
from timetable_verification.adapters.myciti import (
    _join_stop_pages, _merge_page_tables, _page_data, _route_header, _stop_visit_names,
)
from timetable_verification.canonical import content_sha256, validate_extraction


FIXTURES = Path(__file__).parent / "fixtures"


def captured_page(code="103"):
    return json.loads((FIXTURES / f"myciti_{code}_page1.json").read_text())


def page_object(capture):
    return SimpleNamespace(
        close=MagicMock(),
        extract_words=lambda: copy.deepcopy(capture["words"]),
        extract_tables=lambda: copy.deepcopy(capture["tables"]),
    )


def parse_capture(capture, code="103"):
    pdf = MagicMock()
    pdf.__enter__.return_value.pages = [page_object(capture)]
    with patch("timetable_verification.adapters.myciti.pdfplumber.open", return_value=pdf):
        return MyCitiAdapter().parse_pdf(
            DiscoveredSource("MyCiti", code, f"https://fixtures.test/{code}-timetable.pdf"),
            b"captured extractor output",
        )


class MyCitiHeaderTest(unittest.TestCase):
    def test_page_caches_are_released_before_next_page_even_on_failure(self):
        for fail in [False, True]:
            with self.subTest(fail=fail):
                pages = [page_object(captured_page()), page_object(captured_page())]
                pdf = MagicMock()
                pdf.__enter__.return_value.pages = pages

                def read_page(page, number, name):
                    if number == 2:
                        pages[0].close.assert_called_once()
                        if fail:
                            raise ParseError('invalid second page')
                        return None
                    return _page_data(page, number, name)

                source = DiscoveredSource('MyCiti', '103', 'https://fixtures.test/103.pdf')
                with patch('timetable_verification.adapters.myciti.pdfplumber.open', return_value=pdf), \
                     patch('timetable_verification.adapters.myciti._page_data', side_effect=read_page):
                    if fail:
                        with self.assertRaisesRegex(ParseError, 'invalid second page'):
                            MyCitiAdapter().parse_pdf(source, b'captured pages')
                    else:
                        MyCitiAdapter().parse_pdf(source, b'captured pages')
                for page in pages:
                    page.close.assert_called_once()

    def test_known_good_legacy_pdf_has_identical_canonical_content(self):
        data = base64.b64decode((FIXTURES / "myciti_242.pdf.b64").read_bytes())
        extraction = MyCitiAdapter().parse_pdf(
            DiscoveredSource("MyCiti", "242", "https://fixtures.test/242-timetable.pdf"), data
        )
        self.assertEqual(content_sha256(extraction),
                         "71236edc15b05f0850a5ec073daa19af768bf116f27eb3e8797398881ecc136c")

    def test_actual_extractor_output_is_reproducible(self):
        capture = captured_page()
        data = base64.b64decode((FIXTURES / "myciti_103.pdf.b64").read_bytes())
        with pdfplumber.open(io.BytesIO(data)) as pdf:
            self.assertEqual(pdf.pages[0].extract_words(), capture["words"])
            self.assertEqual(pdf.pages[0].extract_tables(), capture["tables"])

    def test_actual_103_output_keeps_header_and_stop_times_separate(self):
        route = parse_capture(captured_page())["routes"][0]
        self.assertEqual(route["code"], "103")
        self.assertEqual(route["name"], "ORANJEZICHT - GARDENS - CIVIC CENTRE")
        direction = route["directions"][0]
        self.assertEqual((direction["code"], direction["name"]), ("103", "To Oranjezicht"))
        service = direction["services"][0]
        self.assertEqual(service["label"], "MONDAYS TO FRIDAYS")
        self.assertEqual(service["service_days"], ["monday", "tuesday", "wednesday", "thursday", "friday"])
        self.assertEqual(len(service["trips"]), 23)
        times = service["trips"][0]["times"]
        self.assertEqual(len(times), 13)
        self.assertEqual([(times[i]["stop_name"], times[i]["time"]) for i in [0, 6, 12]],
                         [("Civic Centre", "05:50"), ("Gardens", "06:05"), ("Chesterfield", "06:15")])
        self.assertEqual(service["trips"][-1]["times"][-1]["time"], "19:05")

    def test_complete_103_pdf_keeps_both_directions_and_all_services(self):
        data = base64.b64decode((FIXTURES / "myciti_103.pdf.b64").read_bytes())
        route = MyCitiAdapter().parse_pdf(
            DiscoveredSource("MyCiti", "103", "https://fixtures.test/103-timetable.pdf"), data
        )["routes"][0]
        self.assertEqual([d["name"] for d in route["directions"]], ["To Oranjezicht", "To Civic Centre"])
        self.assertEqual([len(d["services"]) for d in route["directions"]], [3, 3])
        self.assertEqual(sum(len(s["trips"]) for d in route["directions"] for s in d["services"]), 138)
        self.assertEqual(route["directions"][1]["services"][0]["trips"][0]["times"][-1]["time"], "06:48")

    def test_header_separators_whitespace_and_alphanumeric_codes(self):
        for code in ["103", "214a", "D08", "T01X"]:
            for separator in [":", "-", "–"]:
                with self.subTest(code=code, separator=separator):
                    self.assertEqual(_route_header([code + "\u00a0" + separator, "Marine\nCircle"], "test"),
                                     (code.upper(), "Marine Circle"))

    def test_alphanumeric_source_code_is_matched_exactly(self):
        for code in ["214A", "D08"]:
            with self.subTest(code=code):
                capture = captured_page()
                capture["words"][0]["text"] = code
                route = parse_capture(capture, code)["routes"][0]
                self.assertEqual(route["code"], code)
                self.assertEqual(route["directions"][0]["code"], code)
                with self.assertRaisesRegex(ParseError, "did not match PDF routes"):
                    parse_capture(capture, "214" if code == "214A" else "D09")

    def test_missing_code_or_title_is_not_invented_from_source(self):
        for removed_heights in [{11.0}, {10.0}, {11.0, 10.0}]:
            with self.subTest(removed_heights=removed_heights):
                capture = captured_page()
                capture["words"] = [w for w in capture["words"] if round(w["height"], 1) not in removed_heights]
                with self.assertRaisesRegex(ParseError, "missing route code/title"):
                    parse_capture(capture)

    def test_invalid_codes_and_empty_titles_are_rejected(self):
        for header in ["ABC: Destination", "103/104: Destination", "103:", "103 –", "103 – 123"]:
            with self.subTest(header=header), self.assertRaisesRegex(ParseError, "missing route code/title"):
                _route_header([header], "test")

    def test_wrong_source_is_rejected(self):
        with self.assertRaisesRegex(ParseError, "source key 102 did not match PDF routes"):
            parse_capture(captured_page(), "102")

    def test_legacy_header_and_direction_remain_supported_and_validated(self):
        capture = captured_page()
        capture["words"] = [
            {"text": "103:", "height": 13.5},
            {"text": "ORANJEZICHT - GARDENS - CIVIC CENTRE", "height": 13.5},
            {"text": "MONDAYS TO FRIDAYS", "height": 12.0},
            {"text": "Direction: To 103 Oranjezicht", "height": 10.5},
        ]
        capture["tables"] = [capture["tables"][1]]
        route = parse_capture(capture)["routes"][0]
        self.assertEqual(route["name"], "ORANJEZICHT - GARDENS - CIVIC CENTRE")
        self.assertEqual(route["directions"][0]["name"], "To Oranjezicht")
        capture["words"][-1]["text"] = "Direction: To 104 Oranjezicht"
        with self.assertRaisesRegex(ParseError, "direction code did not match route"):
            parse_capture(capture)

    def test_modern_loop_direction_preserves_printed_name(self):
        capture = captured_page()
        capture["words"] = [w for w in capture["words"] if round(w["height"], 1) != 8.5]
        capture["words"].append({"text": "Table View", "height": 8.5})
        route = parse_capture(capture)["routes"][0]
        self.assertEqual(route["directions"][0]["name"], "Table View")

    def test_malformed_grid_row_is_not_dropped_as_decoration(self):
        capture = captured_page()
        capture["tables"][1].append(["Broken stop", ""])
        with self.assertRaisesRegex(ParseError, "invalid timetable row"):
            parse_capture(capture)


class MyCitiRepeatedStopTest(unittest.TestCase):
    def test_stacked_trip_blocks_are_columns_not_repeat_visits(self):
        route = parse_capture(captured_page("237"), "237")["routes"][0]
        service = route["directions"][0]["services"][0]
        self.assertEqual(len(service["trips"]), 54)
        self.assertEqual(len(service["trips"][0]["times"]), 13)
        self.assertEqual([t["stop_name"] for t in service["trips"][0]["times"]].count("Wesfleur Hospital"), 1)
        self.assertEqual([service["trips"][i]["times"][0]["time"] for i in [0, 26, 27, 53]],
                         ["04:05", "12:34", "12:54", "20:54"])
        self.assertEqual(service["trips"][-1]["times"][-1]["time"], "21:00")

    def test_stacked_blocks_with_different_stop_order_are_rejected(self):
        with self.assertRaisesRegex(ParseError, "split tables have different stops"):
            _merge_page_tables([[
                ["A", "Dep", "06:00"], ["B", "Arr", "06:10"],
                ["B", "Dep", "07:00"], ["A", "Arr", "07:10"],
            ]], "test", 1)

    def test_actual_separate_visits_preserve_order_and_times(self):
        for code, name, first, second, count in [
            ("104", "Breakwater", "06:19", "06:22", 25),
            ("d08", "Bolt", "05:40", "05:46", 23),
        ]:
            with self.subTest(code=code):
                capture = captured_page(code)
                rows = _page_data(page_object(capture), 1, code)["rows"]
                self.assertEqual([i for i, r in enumerate(rows) if r[0] == name], [8, 10])
                extraction = parse_capture(capture, code.upper())
                validate_extraction(extraction)
                service = extraction["routes"][0]["directions"][0]["services"][0]
                times = service["trips"][0]["times"]
                self.assertEqual(len(times), count)
                self.assertEqual([t["sequence"] for t in times], list(range(count)))
                self.assertEqual([(times[i]["stop_name"], times[i]["time"]) for i in [8, 10]],
                                 [(name + " (visit 1)", first), (name + " (visit 2)", second)])
                self.assertEqual([t["raw_time"] for t in times], [r[2] for r in rows])
                self.assertEqual(times[9]["stop_name"], rows[9][0])

    def test_identical_adjacent_and_unproven_duplicate_rows_still_fail(self):
        for rows in [
            [["A", "", "06:00"], ["B", "", "06:01"], ["a", "", "06:00"]],
            [["A", "", "06:00"], ["A", "", "06:02"]],
            [["A", "", "06:00", "–"], ["B", "", "06:01", "06:05"], [" A ", "", "–", "06:06"]],
        ]:
            with self.subTest(rows=rows), self.assertRaisesRegex(ParseError, "ambiguous repeated stop rows"):
                _stop_visit_names(rows)

    def test_unique_stop_names_are_unchanged(self):
        rows = [["A", "Dep", "06:00"], ["B", "Arr", "06:02"]]
        self.assertEqual(_stop_visit_names(rows), ["A", "B"])


class MyCitiVerticalContinuationTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.pdf_bytes = base64.b64decode((FIXTURES / "myciti_108.pdf.b64").read_bytes())
        with pdfplumber.open(io.BytesIO(cls.pdf_bytes)) as pdf:
            cls.pages = [_page_data(page, n, "108-timetable.pdf")
                         for n, page in enumerate(pdf.pages, start=1)]

    def test_complete_108_pdf_preserves_all_trips_and_stops_across_both_breaks(self):
        extraction = MyCitiAdapter().parse_pdf(
            DiscoveredSource("MyCiti", "108", "https://fixtures.test/108-timetable.pdf"),
            self.pdf_bytes,
        )
        route = extraction["routes"][0]
        self.assertEqual((route["code"], route["name"]),
                         ("108", "HANGBERG - HOUT BAY HARBOUR - SEA POINT"))
        directions = route["directions"]
        self.assertEqual([d["name"] for d in directions], ["To Hangberg", "To Adderley"])
        self.assertEqual([len(d["services"]) for d in directions], [1, 1])
        self.assertEqual([len(d["services"][0]["trips"]) for d in directions], [33, 37])
        for index, direction in enumerate(directions):
            service = direction["services"][0]
            self.assertEqual(service["service_days"],
                             ["monday", "tuesday", "wednesday", "thursday", "friday"])
            # Each trip must keep the exact same column through all 46 source
            # rows, including unserved cells on either side of the page break.
            source_rows = self.pages[index * 2]["rows"] + self.pages[index * 2 + 1]["rows"]
            for column, trip in enumerate(service["trips"], start=2):
                times = trip["times"]
                self.assertEqual(len(times), 46)
                self.assertEqual([t["sequence"] for t in times], list(range(46)))
                self.assertEqual([t["stop_name"] for t in times], [r[0] for r in source_rows])
                self.assertEqual([t["raw_time"] for t in times], [r[column] for r in source_rows])
        outward = directions[0]["services"][0]["trips"]
        inward = directions[1]["services"][0]["trips"]
        self.assertEqual([(t["stop_name"], t["time"]) for t in outward[0]["times"][42:]],
                         [("Oceana", "06:49"), ("Bayview", "06:50"), ("Marlin", None), ("Hangberg", None)])
        self.assertEqual(outward[-1]["times"][-1]["time"], "21:31")
        self.assertEqual([(t["stop_name"], t["time"]) for t in inward[0]["times"][42:]],
                         [("Alfred", "06:35"), ("Riebeeck", "06:38"),
                          ("Adderley", "06:40"), ("Adderley Holding", "06:44")])
        self.assertEqual(inward[-1]["times"][-2]["time"], "21:18")
        self.assertEqual(inward[-1]["times"][-1]["stop_time_type"], "not_served")

    def test_missing_continuation_cannot_produce_a_partial_timetable(self):
        with pdfplumber.open(io.BytesIO(self.pdf_bytes)) as actual:
            truncated = MagicMock()
            truncated.__enter__.return_value.pages = actual.pages[:1]
            with patch("timetable_verification.adapters.myciti.pdfplumber.open", return_value=truncated):
                with self.assertRaisesRegex(ParseError, "incomplete .*43 of 46 stops"):
                    MyCitiAdapter().parse_pdf(
                        DiscoveredSource("MyCiti", "108", "https://fixtures.test/108-timetable.pdf"),
                        b"truncated PDF",
                    )

    def test_continuation_must_be_consecutive_and_have_the_same_header(self):
        for key, value in [
            ("page_number", 3), ("code", "109"), ("route_name", "Other route"),
            ("direction_label", "To Adderley"), ("service_label", "SATURDAYS"),
            ("summary", (46, 34, "05:47–20:22")),
            ("summary", (46, 33, "05:48–20:22")), ("summary", None),
        ]:
            with self.subTest(key=key, value=value):
                pages = copy.deepcopy(self.pages[:2])
                pages[1][key] = value
                with self.assertRaisesRegex(ParseError, "page/header mismatch"):
                    _join_stop_pages(pages, "108")

    def test_mismatched_and_ragged_trip_columns_are_rejected(self):
        for page_number in [0, 1]:
            for every_row in [False, True]:
                with self.subTest(page=page_number, every_row=every_row):
                    pages = copy.deepcopy(self.pages[:2])
                    rows = pages[page_number]["rows"] if every_row else pages[page_number]["rows"][:1]
                    for row in rows:
                        row.pop()
                    with self.assertRaisesRegex(ParseError, "trip column count changed"):
                        _join_stop_pages(pages, "108")

    def test_reordered_trip_columns_fail_the_seam_check(self):
        pages = copy.deepcopy(self.pages[:2])
        for row in pages[1]["rows"]:
            row[2:] = reversed(row[2:])
        with self.assertRaisesRegex(ParseError, "moves backwards at the page break"):
            _join_stop_pages(pages, "108")

    def test_without_comparable_times_the_join_is_ambiguous(self):
        pages = copy.deepcopy(self.pages[:2])
        for row in pages[1]["rows"]:
            row[2:] = ["–"] * 33
        with self.assertRaisesRegex(ParseError, "no comparable times"):
            _join_stop_pages(pages, "108")

    def test_departure_and_arrival_markers_must_bound_the_complete_grid(self):
        for page_number, row_number, marker in [
            (0, 0, ""), (0, -1, "Arr"), (1, 0, "Dep"), (1, -1, ""),
        ]:
            with self.subTest(page=page_number, row=row_number, marker=marker):
                pages = copy.deepcopy(self.pages[:2])
                pages[page_number]["rows"][row_number][1] = marker
                with self.assertRaisesRegex(ParseError, "departure|arrival"):
                    _join_stop_pages(pages, "108")

    def test_excess_or_missing_stop_rows_are_rejected(self):
        for extra in [False, True]:
            with self.subTest(extra=extra):
                pages = copy.deepcopy(self.pages[:2])
                if extra:
                    pages[1]["rows"].insert(0, copy.deepcopy(pages[1]["rows"][0]))
                else:
                    pages[1]["rows"].pop()
                with self.assertRaisesRegex(ParseError, "printed stop count|incomplete"):
                    _join_stop_pages(pages, "108")

    def test_orphaned_continuation_page_is_rejected(self):
        with self.assertRaisesRegex(ParseError, "no starting departure row"):
            _join_stop_pages(copy.deepcopy(self.pages[1:2]), "108")


if __name__ == "__main__":
    unittest.main()
