// Self-check for pi-clipdrop's remote side: mock the Windows helper on loopback, then prove
// fetch → sanitize → save → text-replace end to end. Run:
//   node --experimental-strip-types --test test/

import assert from "node:assert/strict";
import { createServer } from "node:net";
import { readFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { helper, safeName, saveDropped, uploadPaths } from "../extensions/clipdrop.ts";

const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
const FILEDATA = Buffer.from("report-bytes-日本語");

function mockHelper() {
	const srv = createServer((sock) => {
		let line = "";
		sock.once("data", (d) => {
			line = d.toString("utf8").trim();
			if (line === "PING") sock.write("OK 0\n");
			else if (line === "PNG") {
				sock.write(`OK ${PNG.length}\n`);
				sock.end(PNG);
			} else if (line === "FILE E:\\demo\\ok.bin") {
				sock.write(`OK ${FILEDATA.length}\n`);
				sock.end(FILEDATA);
			} else sock.write("ERR no\n");
		});
	});
	return new Promise((res) => srv.listen(0, "127.0.0.1", () => res({ srv, port: srv.address().port })));
}

test("safeName drops paths and hidden prefixes", () => {
	assert.equal(safeName("../../etc/passwd"), "passwd");
	assert.equal(safeName("C:\\Users\\a\\报告 1.pdf"), "报告 1.pdf");
	assert.equal(safeName(".env"), "env");
	assert.equal(safeName(""), "upload");
});

test("saveDropped writes once and never clobbers", () => {
	const cwd = mkdtempSync(join(tmpdir(), "clip-"));
	const a = saveDropped(cwd, "x.txt", Buffer.from("one"));
	const b = saveDropped(cwd, "x.txt", Buffer.from("two"));
	assert.notEqual(a, b);
	assert.equal(readFileSync(a, "utf8"), "one");
	assert.equal(readFileSync(b, "utf8"), "two");
});

test("helper parses OK/ERR framing and survives a dead port", async () => {
	const { srv, port } = await mockHelper();
	assert.equal((await helper("PING", 2000, port)).length, 0);
	assert.deepEqual(await helper("PNG", 2000, port), PNG);
	assert.equal(await helper("FILE E:\\demo\\missing.bin", 2000, port), undefined);
	assert.equal(await helper("PING", 2000, 1), undefined);
	srv.close();
});

test("uploadPaths rewrites quoted and bare Windows paths", async () => {
	const { srv, port } = await mockHelper();
	process.env.PI_CLIPDROP_PORT = String(port);
	const cwd = mkdtempSync(join(tmpdir(), "clip-"));
	const text = 'check "E:\\demo\\ok.bin" and C:\\nope.txt now';
	const { text: out, uploaded, missed } = await uploadPaths(cwd, text);
	srv.close();
	assert.equal(uploaded.length, 1);
	assert.ok(missed[0].startsWith("C:\\nope.txt"), missed[0]);
	assert.ok(out.includes(join(cwd, ".pi-drop", "ok.bin")), out);
	assert.ok(out.includes("C:\\nope.txt"), "missed path stays untouched");
	assert.equal(readFileSync(uploaded[0], "utf8"), "report-bytes-日本語");
	delete process.env.PI_CLIPDROP_PORT;
});
