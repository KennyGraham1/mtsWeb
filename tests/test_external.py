import unittest
from unittest import mock

from mtsweb import external


class AutoGcmtDownloadTests(unittest.TestCase):
    def test_historical_bundle_is_required(self):
        with mock.patch.object(
                external, "_auto_gcmt_urls",
                return_value=["bundle.gz", "recent.ndk"]), \
             mock.patch.object(
                 external, "_download", side_effect=OSError("offline")):
            with self.assertRaisesRegex(RuntimeError, "historical bundle failed"):
                external._download_auto_gcmt()

    def test_recent_download_failures_are_reported_as_partial(self):
        record = "\n".join([
            "PDE  2025/01/01 01:29:39.6 -41.00   174.00  10.0 5.2 0.0 NZ",
            "line 2", "line 3", "line 4", "line 5",
        ]) + "\n"
        with mock.patch.object(
                external, "_auto_gcmt_urls",
                return_value=["bundle.gz", "recent.ndk"]), \
             mock.patch.object(
                 external, "_download",
                 side_effect=[record.encode(), OSError("not published")]):
            text, skipped = external._download_auto_gcmt()

        self.assertEqual(text, record)
        self.assertEqual(skipped, ["recent.ndk"])


if __name__ == "__main__":
    unittest.main()
