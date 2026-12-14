import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { tr } from "./i18n";

export const rangeSize = 8 * 1024 * 1024;

type Reply = { offset: number; done?: boolean; failure?: string };
type Op = "status" | "append" | "commit" | "cancel";
type Progress = (loaded: number, stage?: string) => void;

function reconnect() {
  return Object.assign(Error(tr("task.reselect")), { retry: true });
}

export async function rangeUpload(
  file: File,
  target: string,
  revision: string | undefined,
  signal: AbortSignal,
  progress: Progress,
): Promise<boolean> {
  const size = file.size;
  const query = new URLSearchParams({
    target: "upload-v1:" + target,
    ...(revision ? { replace_revision: revision } : {}),
  });
  const url = "/api/v1/files/content?" + query;

  // HTTP on the local network cannot rely on Web Crypto. Keep memory bounded
  // and identify the same bytes across reloads without persisting File objects.
  progress(0, tr("task.hashing"));
  const hash = sha256.create();
  for (let offset = 0; offset < size; offset += rangeSize) {
    if (signal.aborted) return false;
    hash.update(
      new Uint8Array(
        await file.slice(offset, offset + rangeSize).arrayBuffer(),
      ),
    );
  }
  const digest = bytesToHex(hash.digest());

  function request(op: Op, offset = 0): Promise<Reply> {
    return new Promise((resolve, reject) => {
      const header = JSON.stringify({ op, size, digest, offset }) + "\n";
      const part =
        op === "append" ? file.slice(offset, offset + rangeSize) : new Blob();
      const xhr = new XMLHttpRequest();
      xhr.open("PUT", url);
      xhr.setRequestHeader("X-PaNasMs-Request", "1");
      xhr.responseType = "json";
      xhr.timeout = op === "commit" || op === "status" ? 3600000 : 120000;
      xhr.upload.onprogress = (event) => {
        if (op === "append" && event.lengthComputable) {
          progress(
            offset +
              Math.min(part.size, Math.max(0, event.loaded - header.length)),
          );
        }
      };
      xhr.onerror = xhr.ontimeout = () => reject(reconnect());
      xhr.onload = () => {
        const reply: Reply | null = xhr.response;
        if (
          xhr.status >= 500 ||
          xhr.status === 0 ||
          reply?.failure === "busy" ||
          reply?.failure === "offset"
        ) {
          reject(reconnect());
        } else if (reply?.failure === "conflict") {
          reject(
            Object.assign(Error(tr("task.replaceUnavailable")), {
              conflict: true,
            }),
          );
        } else if (reply?.failure === "checksum") {
          reject(Error(tr("task.checksum")));
        } else if (
          xhr.status !== 200 ||
          !reply ||
          reply.failure ||
          !Number.isSafeInteger(reply.offset) ||
          reply.offset < 0 ||
          reply.offset > size ||
          (reply.done && reply.offset !== size) ||
          (op === "append" && reply.offset !== offset + part.size) ||
          (op === "commit" && !reply.done)
        ) {
          reject(
            Error(
              tr("check_permissions_and_ensure_the_file_name_is_not__5eb4d1e2"),
            ),
          );
        } else resolve(reply);
      };
      xhr.send(new Blob([header, part]));
    });
  }

  let retries = 0;
  let loaded = 0;
  let pendingCommit = false;
  while (!signal.aborted) {
    try {
      // Reconcile after every lost reply, including a commit that may have
      // published the destination before the connection dropped.
      const state = await request("status");
      if (state.done) return true;
      pendingCommit = false;
      loaded = state.offset;
      progress(loaded);
      while (loaded < size && !signal.aborted) {
        const result = await request("append", loaded);
        loaded = result.offset;
        progress(loaded);
        retries = 0;
      }
      if (signal.aborted) break;
      progress(size, tr("task.verifying"));
      pendingCommit = true;
      await request("commit");
      return true;
    } catch (error) {
      if (signal.reason === "session") return false;
      if ((error as { conflict?: boolean }).conflict) {
        await request("cancel");
        throw error;
      }
      if (signal.aborted) break;
      if (!(error as { retry?: boolean }).retry || retries >= 3) throw error;
      progress(loaded, tr("task.reconnecting"));
      await new Promise((resolve) =>
        setTimeout(resolve, 1000 * 2 ** retries++),
      );
    }
  }
  // Serialize cancellation behind the active range. Aborting its socket first
  // would allow an in-flight writer to recreate an already discarded partial.
  if (signal.reason === "session") return false;
  try {
    if (pendingCommit && (await request("status")).done) return true;
    if (signal.reason === "session") return false;
    await request("cancel");
    return false;
  } catch {
    throw Object.assign(Error(tr("task.cancelUnknown")), { unconfirmed: true });
  }
}
