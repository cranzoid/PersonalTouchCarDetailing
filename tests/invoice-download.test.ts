import { execFileSync } from "child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import path from "path";
import { describe, expect, it } from "vitest";
import { buildZip } from "../src/lib/zip";

describe("buildZip", () => {
  it("writes an archive that a real unzip reads back byte for byte", () => {
    const files = [
      { name: "INV-3000.pdf", data: Buffer.from("%PDF-1.3 first") },
      { name: "INV-3001.pdf", data: Buffer.from([0, 255, 1, 254, 80, 75, 3, 4]) },
    ];
    const dir = mkdtempSync(path.join(tmpdir(), "ptcd-zip-"));
    try {
      const archive = path.join(dir, "invoices.zip");
      writeFileSync(archive, buildZip(files));
      // -t verifies every CRC; a bad header or checksum exits non-zero.
      execFileSync("unzip", ["-tq", archive]);
      execFileSync("unzip", ["-q", archive, "-d", path.join(dir, "out")]);
      for (const file of files) expect(readFileSync(path.join(dir, "out", file.name))).toEqual(file.data);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
