import type { QueryClient } from "@tanstack/react-query";
import { newID } from "@panasms/layout";
import { managed, type Job } from "@panasms/operations";
import { listFolder } from "./list-folder";
import { rangeSize, rangeUpload } from "./range-upload";
import { tr } from "./i18n";

// The shell observes this session-local contract, independently of the Files route.
export const uploadKey = ["file-uploads"] as const;
export type FileItem = { name: string; path: string; directory: boolean; revision?: string; link?: boolean };
export type FileAction = "upload" | "copy" | "move" | "trash" | "delete";
export type ConflictMode = "replace" | "rename" | "skip";
type Decision = { mode: ConflictMode; name?: string; all?: boolean };
export type FileTask = {
  id: string; kind: FileAction; destination: string; name: string;
  count: number; completed: number; processed: number; skipped: number;
  loaded: number; total: number; status: "queued" | "running" | "waiting" | "succeeded" | "failed" | "cancelled";
  errors: string[]; jobPercent?: number; stage?: string; jobId?: string; jobIds: string[]; cancelling?: boolean; cancel: () => void;
  conflict?: { name: string; destination: string; suggested: string; directory: boolean; replaceAllowed: boolean; resolve: (choice: Decision) => void };
};
const queues = new WeakMap<QueryClient, Promise<void>>();
const terminal = new Set(["succeeded", "failed", "cancelled", "interrupted"]);
const join = (folder: string, name: string) => folder.replace(/\/$/, "") + "/" + name;
export function renamed(name: string, names: Set<string>, directory: boolean) {
  const dot = directory ? -1 : name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name, extension = dot > 0 ? name.slice(dot) : "";
  for (let i = 1; ; i++) {
    const candidate = `${stem} (${i})${extension}`;
    if (!names.has(candidate)) return candidate;
  }
}
export const validName = (name: string) => !!name && name === name.trim() && !/[\/\x00-\x1f\x7f]/.test(name) && ![".", ".."].includes(name) && new TextEncoder().encode(name).length <= 255;
export function enqueueUpload(q: QueryClient, files: File[], destination: string) {
  enqueue(q, "upload", files.map(file => ({ name: file.name, path: "", directory: false })), destination, files);
}
export function enqueueFiles(q: QueryClient, kind: Exclude<FileAction, "upload">, items: FileItem[], destination: string, conflict?: ConflictMode) {
  enqueue(q, kind, items, destination, [], conflict);
}
// Restoring is a move out of the trash into the folder the item came from: the shell shows it
// as a move, name conflicts are resolved the same way, and the server tidies the trash afterwards.
export function enqueueRestore(q: QueryClient, items: FileItem[], destination: string) {
  enqueue(q, "move", items, destination, [], undefined, true);
}
function enqueue(q: QueryClient, kind: FileAction, items: FileItem[], destination: string, files: File[] = [], conflict?: ConflictMode, restore = false) {
  if (!items.length) return;
  q.setQueryDefaults(uploadKey, { gcTime: Infinity, staleTime: Infinity });
  const id = newID();
  let cancelled = false, sessionAlive = true, cancelUnknown = false;
  const listingController = new AbortController();
  let xhr: XMLHttpRequest | undefined;
  let decide: ((choice: Decision) => void) | undefined;
  let preference: Decision["mode"] | undefined = conflict;
  const beforeUnload = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = ""; };
  const cancel = () => {
    cancelled = true;
    listingController.abort(sessionAlive ? "cancel" : "session");
    window.removeEventListener("beforeunload", beforeUnload);
    xhr?.abort();
    decide?.({ mode: "skip" });
    publish(task.status === "queued" || task.status === "waiting" ? { status: "cancelled", conflict: undefined } : { cancelling: true });
  };
  let task: FileTask = {
    id, kind, destination, name: items[0].name, count: items.length,
    completed: 0, processed: 0, skipped: 0, loaded: 0,
    total: files.reduce((sum, file) => sum + file.size, 0), status: "queued", errors: [], jobIds: [], cancel,
  };
  const publish = (patch: Partial<FileTask>) => {
    task = { ...task, ...patch };
    if (sessionAlive) q.setQueryData<FileTask[]>(uploadKey, old => old?.map(item => item.id === id ? task : item));
  };
  q.setQueryData<FileTask[]>(uploadKey, old => [
    ...(old ?? []).filter(item => !terminal.has(item.status)),
    ...(old ?? []).filter(item => terminal.has(item.status)).slice(-19), task,
  ]);
  window.addEventListener("beforeunload", beforeUnload);
  const unsubscribe = q.getQueryCache().subscribe(event => {
    if (event.type === "removed" && event.query.queryKey[0] === uploadKey[0]) { sessionAlive = false; cancel(); }
  });
  async function listing() {
    try {
      const data = await listFolder<{ entries: FileItem[] }>(destination, listingController.signal);
      return data.entries;
    } catch (error) {
      if (restore) throw Error(tr("trash.originalMissing", { folder: destination }));
      throw error;
    }
  }
  async function resolveDestination(item: FileItem, forceAsk = false): Promise<{ target: string; revision?: string; mode?: Decision["mode"] } | null> {
    let name = item.name;
    while (!cancelled) {
      const entries = await listing();
      if (cancelled) return null;
      const existing = entries.find(entry => entry.name === name);
      if (!existing) return { target: join(destination, name) };
      if (existing.directory && item.directory && !existing.link && existing.path !== item.path && preference) return { target: existing.path };
      const names = new Set(entries.map(entry => entry.name));
      const suggested = renamed(item.name, names, item.directory);
      const replaceAllowed = !existing.link && !!existing.revision && existing.directory === item.directory && existing.path !== item.path;
      let decision: Decision;
      if (preference && !forceAsk && (preference !== "replace" || replaceAllowed)) decision = { mode: preference };
      else {
        decision = await new Promise<Decision>(resolve => {
          decide = resolve;
          publish({ status: "waiting", conflict: { name, destination: join(destination, name), suggested, directory: item.directory, replaceAllowed, resolve } });
          window.dispatchEvent(new CustomEvent("panasms:toast", { detail: tr("task.conflictNotice", { name }) }));
        });
        decide = undefined;
        publish({ status: "running", conflict: undefined });
      }
      if (cancelled) return null;
      if (decision.all) preference = decision.mode;
      // A folder choice covers the conflicts inside that folder only; later items ask again.
      if (existing.directory && item.directory && !existing.link && existing.path !== item.path) return { target: existing.path, mode: decision.mode };
      if (decision.mode === "skip") { publish({ skipped: task.skipped + 1 }); return null; }
      if (decision.mode === "replace") {
        if (!replaceAllowed) throw Error(tr("task.replaceUnavailable"));
        return { target: join(destination, name), revision: existing.revision };
      }
      name = decision.name || suggested;
      if (!validName(name)) throw Error(tr("task.invalidName"));
      forceAsk = true;
    }
    return null;
  }
  async function waitJob(id: string) {
    let sentCancel = false, missing = 0;
    while (sessionAlive) {
      let jobs: (Job & { canCancel?: boolean; percent?: number })[];
      try { jobs = await managed<(Job & { canCancel?: boolean; percent?: number })[]>("jobs"); }
      catch {
        publish({ stage: tr("task.reconnecting") });
        await new Promise(resolve => setTimeout(resolve, 2000));
        continue;
      }
      if (!sessionAlive) return;
      q.setQueryData(["jobs"], jobs);
      const job = jobs.find(job => job.id === id);
      if (!job) { if (++missing > 5) throw Error(tr("task.unknownResult")); }
      else {
        missing = 0;
        if (terminal.has(job.status)) {
          if (job.status !== "succeeded") throw Error(typeof job.result?.error === "string" ? job.result.error : job.stage);
          return;
        }
        publish({ stage: cancelled ? tr("task.stopping") : job.stage, jobPercent: job.percent });
        if (cancelled && job.canCancel && !sentCancel) {
          try { await managed("cancel", { id }); sentCancel = true; } catch { /* Retry while the job remains cancellable. */ }
        }
      }
      await new Promise(resolve => setTimeout(resolve, 500));
    }
  }
  async function operation(item: FileItem, target?: string, revision?: string, mode = preference) {
    publish({ jobPercent: undefined });
    const action = restore ? "file.restore" : "file." + kind;
    const params = { target: item.path, ...(target ? { destination: target } : {}), ...(revision ? { replace_revision: revision } : {}), ...(mode && (kind === "copy" || kind === "move") ? { conflict: mode } : {}) };
    const plan = await managed<{ fingerprint: string; confirmation: string }>("plan", { action, params });
    if (cancelled) return false;
    const job = await managed<{ id: string }>("run", { id: newID(), action, params, fingerprint: plan.fingerprint, confirmation: plan.confirmation });
    publish({ jobId: job.id, jobIds: [...task.jobIds, job.id] });
    await waitJob(job.id);
    publish({ jobId: undefined, stage: undefined });
    return sessionAlive;
  }
  function upload(file: File, target: string, revision: string | undefined, processedBytes: number) {
    if (file.size > rangeSize && target.startsWith("/")) {
      return rangeUpload(file, target, revision, listingController.signal, (loaded, stage) =>
        publish({ loaded: processedBytes + loaded, stage: cancelled ? tr("task.stopping") : stage }),
      );
    }
    return new Promise<boolean>((resolve, reject) => {
      xhr = new XMLHttpRequest();
      const query = new URLSearchParams({ target, ...(revision ? { replace_revision: revision } : {}) });
      xhr.open("PUT", "/api/v1/files/content?" + query);
      xhr.setRequestHeader("X-PaNasMs-Request", "1");
      xhr.upload.onprogress = e => { if (e.lengthComputable) publish({ loaded: processedBytes + Math.min(file.size, e.loaded) }); };
      xhr.onload = () => {
        if (xhr?.status === 204) resolve(true);
        else reject(Object.assign(Error(tr("check_permissions_and_ensure_the_file_name_is_not__5eb4d1e2")), { conflict: xhr?.status === 409 }));
      };
      xhr.onerror = () => reject(Error(tr("transfer_interrupted_74125ab8")));
      xhr.onabort = () => reject(Error(tr("transfer_cancelled_40cfcf6a")));
      xhr.send(file);
    });
  }
  const run = async () => {
    let processedBytes = 0;
    try {
      for (const [index, item] of items.entries()) {
        if (cancelled) break;
        publish({ status: "running", name: item.name });
        try {
          if (kind === "upload" || kind === "copy" || kind === "move") {
            let destinationInfo = await resolveDestination(item);
            if (destinationInfo && !cancelled) {
              if (kind === "upload") {
                let committed = false;
                try { committed = await upload(files[index], destinationInfo.target, destinationInfo.revision, processedBytes); }
                catch (error) {
                  if (cancelled || !(error as { conflict?: boolean }).conflict) throw error;
                  if ((error as { unconfirmed?: boolean }).unconfirmed) {
                    cancelUnknown = true;
                    publish({ errors: [...task.errors, `${item.name}: ${(error as Error).message}`] });
                  }
                  const entries = await listing();
                  if (!entries.some(entry => entry.path === destinationInfo!.target)) throw error;
                  destinationInfo = await resolveDestination({ ...item, name: destinationInfo.target.split('/').at(-1)! }, true);
                  if (destinationInfo && !cancelled) committed = await upload(files[index], destinationInfo.target, destinationInfo.revision, processedBytes);
                }
                if (committed) publish({ completed: task.completed + 1 });
              } else if (await operation(item, destinationInfo.target, destinationInfo.revision, destinationInfo.mode ?? preference)) publish({ completed: task.completed + 1 });
            }
          } else if (await operation(item)) publish({ completed: task.completed + 1 });
        } catch (error) {
          if ((error as { unconfirmed?: boolean }).unconfirmed) cancelUnknown = true;
          if (!cancelled || cancelUnknown) publish({ errors: [...task.errors, `${item.name}: ${(error as Error).message}`] });
        } finally { xhr = undefined; publish({ jobId: undefined, stage: undefined }); }
        processedBytes += files[index]?.size ?? 0;
        publish({ processed: task.processed + 1, ...(cancelled ? {} : { loaded: processedBytes }) });
        if (sessionAlive) void q.invalidateQueries({ queryKey: ["files"] });
      }
      const stopped = cancelled && task.completed < task.count && !cancelUnknown;
      publish({ status: stopped ? "cancelled" : task.errors.length ? "failed" : "succeeded", conflict: undefined, cancelling: false, cancel: () => {} });
      if (sessionAlive && !cancelled) window.dispatchEvent(new CustomEvent("panasms:toast", { detail: tr(task.errors.length ? "task.failed" : "task.completed", { completed: task.completed, skipped: task.skipped, count: task.count }) }));
    } finally {
      files = [];
      unsubscribe();
      window.removeEventListener("beforeunload", beforeUnload);
      if (sessionAlive) void q.invalidateQueries({ queryKey: ["files"] });
    }
  };
  const pending = (queues.get(q) ?? Promise.resolve()).then(run);
  queues.set(q, pending);
  void pending.finally(() => { if (queues.get(q) === pending) queues.delete(q); });
}
