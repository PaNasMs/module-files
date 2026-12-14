import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import vm from "node:vm";
import ts from "typescript";
import * as sha from "@noble/hashes/sha2.js";
import * as utils from "@noble/hashes/utils.js";

const source = ts.transpileModule(
  readFileSync(new URL("../frontend/range-upload.ts", import.meta.url), "utf8"),
  {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.CommonJS,
    },
  },
).outputText;

function client(handle) {
  class Request {
    upload = {};
    open(method, url) {
      assert.equal(method, "PUT");
      this.params = new URL(url, "http://nas").searchParams;
    }
    setRequestHeader(name, value) {
      assert.equal(name, "X-PaNasMs-Request");
      assert.equal(value, "1");
    }
    async send(blob) {
      const body = Buffer.from(await blob.arrayBuffer());
      const header = JSON.parse(body.subarray(0, body.indexOf(10)));
      const reply = handle(header, this.params, body);
      if (!reply) return this.onerror();
      this.status = 200;
      this.response = reply;
      this.onload();
    }
  }
  const module = { exports: {} };
  vm.runInNewContext(source, {
    module,
    exports: module.exports,
    Blob,
    Uint8Array,
    URLSearchParams,
    XMLHttpRequest: Request,
    setTimeout: queueMicrotask,
    require: (name) =>
      name.endsWith("sha2.js")
        ? sha
        : name.endsWith("utils.js")
          ? utils
          : { tr: (key) => key },
  });
  return module.exports;
}

test(
  "reselect the same file after restart and recover a lost commit reply with fresh Go workers",
  {
    skip: process.getuid() === 0 && "the Files worker refuses root",
  },
  async (t) => {
    const root = mkdtempSync(join(tmpdir(), "upload-range-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const bin = join(root, "server");
    execFileSync("go", ["build", "-o", bin, "./cmd/server"]);
    const target = join(root, "report:1 #new");
    const { username } = userInfo();
    const calls = [];
    let offline = false;
    function worker(header, params, body) {
      calls.push([header.op, header.offset]);
      assert.equal(params.get("target"), "upload-v1:" + target);
      if (offline) return;
      const output = execFileSync(
        bin,
        [
          "content-user",
          "range",
          username,
          target,
          String(body.length),
          params.get("replace_revision") || "",
        ],
        { input: body },
      );
      return JSON.parse(output);
    }
    const first = client((header, params, body) => {
      const reply = worker(header, params, body);
      if (header.op === "append") offline = true;
      return offline ? null : reply;
    });
    const bytes = Buffer.concat([
      Buffer.alloc(first.rangeSize, 123),
      Buffer.from("second range"),
    ]);
    await assert.rejects(
      first.rangeUpload(
        new File([bytes], "report"),
        target,
        undefined,
        new AbortController().signal,
        () => {},
      ),
      /task.reselect/,
    );
    assert.equal(
      readdirSync(root).filter((name) => name.startsWith(".panasms-upload-"))
        .length,
      1,
    );
    assert.ok(!readdirSync(root).includes("report:1 #new"));
    assert.equal(calls.filter(([op]) => op === "append").length, 1);
    offline = false;
    calls.length = 0;
    const second = client((header, params, body) => {
      const reply = worker(header, params, body);
      return header.op === "commit" ? null : reply;
    });
    const progress = [];
    assert.equal(
      await second.rangeUpload(
        new File([bytes], "report"),
        target,
        undefined,
        new AbortController().signal,
        (n) => progress.push(n),
      ),
      true,
    );
    assert.deepEqual(calls, [
      ["status", 0],
      ["append", first.rangeSize],
      ["commit", 0],
      ["status", 0],
    ]);
    assert.ok(progress.includes(first.rangeSize));
    assert.deepEqual(readFileSync(target), bytes);
    assert.equal(readdirSync(root).length, 2);

    const other = new File([Buffer.from("other")], "other");
    const previous = readFileSync(target);
    await assert.rejects(
      second.rangeUpload(
        other,
        target,
        "f".repeat(64),
        new AbortController().signal,
        () => {},
      ),
      (error) => error.conflict,
    );
    assert.deepEqual(readFileSync(target), previous);
  },
);

test("cancel waits for the active write, removes the partial and does not commit", async () => {
  const controller = new AbortController();
  const ops = [];
  const { rangeUpload } = client(({ op }) => {
    ops.push(op);
    if (op === "append") controller.abort();
    return { offset: op === "append" ? 11 : 0 };
  });
  assert.equal(
    await rangeUpload(
      new File(["test upload"], "file"),
      "/data",
      undefined,
      controller.signal,
      () => {},
    ),
    false,
  );
  assert.deepEqual(ops, ["status", "append", "cancel"]);
});

test("lost cancellation acknowledgement and checksum failures are reported", async () => {
  const controller = new AbortController();
  const file = new File(["payload"], "file");
  const { rangeUpload } = client(({ op }) => {
    if (op === "status") controller.abort();
    return op === "cancel" ? null : { offset: 0 };
  });
  await assert.rejects(
    rangeUpload(file, "/data", undefined, controller.signal, () => {}),
    (error) => error.unconfirmed,
  );
  const mismatch = client(({ op }) =>
    op === "commit" ? { failure: "checksum" } : { offset: file.size },
  );
  await assert.rejects(
    mismatch.rangeUpload(
      file,
      "/data",
      undefined,
      new AbortController().signal,
      () => {},
    ),
    /task.checksum/,
  );
});

test("clearing the session sends no cleanup request as the next user", async () => {
  const controller = new AbortController();
  const ops = [];
  const { rangeUpload } = client(({ op }) => {
    ops.push(op);
    controller.abort("session");
    return { offset: 0 };
  });
  assert.equal(
    await rangeUpload(
      new File(["file"], "file"),
      "/data",
      undefined,
      controller.signal,
      () => {},
    ),
    false,
  );
  assert.deepEqual(ops, ["status"]);
});

test("cancel during a lost commit response reconciles the completed file", async () => {
  const controller = new AbortController();
  const ops = [];
  const { rangeUpload } = client(({ op }) => {
    ops.push(op);
    if (op === "commit") {
      controller.abort();
      return null;
    }
    return { offset: 4, done: controller.signal.aborted };
  });
  assert.equal(
    await rangeUpload(
      new File(["file"], "file"),
      "/data",
      undefined,
      controller.signal,
      () => {},
    ),
    true,
  );
  assert.deepEqual(ops, ["status", "commit", "status"]);
});

test("cancel while hashing a reselected file retries the locked partial", async () => {
  const controller = new AbortController();
  let count = 0;
  const { rangeUpload } = client(({ op }) => {
    assert.equal(op, "cancel");
    return ++count === 1 ? { failure: "busy" } : { offset: 0 };
  });
  assert.equal(
    await rangeUpload(
      new File(["example"], "file"),
      "/data",
      undefined,
      controller.signal,
      () => controller.abort(),
    ),
    false,
  );
  assert.equal(count, 2);
});

test("separate interrupted ranges reset the retry budget after progress", async () => {
  let offset = 0;
  const { rangeUpload, rangeSize } = client(({ op }) => {
    if (op === "append") {
      offset += rangeSize;
      return null;
    }
    if (op === "commit") return { failure: "uncertain" };
    return { offset, done: offset === 4 * rangeSize };
  });
  const file = new File([Buffer.alloc(4 * rangeSize)], "file");
  assert.equal(
    await rangeUpload(
      file,
      "/data",
      undefined,
      new AbortController().signal,
      () => {},
    ),
    true,
  );
  assert.equal(offset, file.size);
});

test("a conflict remains actionable if cleanup cannot be confirmed", async () => {
  const { rangeUpload } = client(({ op }) =>
    op === "status" ? { failure: "conflict" } : null,
  );
  await assert.rejects(
    rangeUpload(
      new File(["test"], "file"),
      "/data",
      undefined,
      new AbortController().signal,
      () => {},
    ),
    (error) => error.conflict && error.unconfirmed,
  );
});

test("uncertain publication checks status before reporting success", async () => {
  const calls = [];
  const { rangeUpload } = client(({ op }) => {
    calls.push(op);
    if (op === "commit") return { failure: "uncertain" };
    return { offset: 4, done: calls.length === 3 };
  });
  assert.equal(
    await rangeUpload(
      new File(["test"], "file"),
      "/data",
      undefined,
      new AbortController().signal,
      () => {},
    ),
    true,
  );
  assert.deepEqual(calls, ["status", "commit", "status"]);
});
