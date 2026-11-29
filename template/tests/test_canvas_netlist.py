import unittest
from pathlib import Path

from canvas_netlist import read_netlist

# A voltage divider that the pinned Canvas MCP drew from a SPICE netlist.
SAMPLE = Path(__file__).with_name("divider.icproj.json")


class ReadNetlistTest(unittest.TestCase):
    def test_reads_the_sample_project_back(self):
        netlist = read_netlist(SAMPLE)

        self.assertIn("R1 in out 1k", netlist)
        self.assertIn("R2 out VSS 1k", netlist)
        self.assertIn("V1 in VSS DC 1", netlist)


if __name__ == "__main__":
    unittest.main()
