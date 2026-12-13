import { listFolder } from "./list-folder";
import { enqueueUpload, enqueueFiles, enqueueRestore } from "./uploads";
import "./files.css";
import { useCloudPlaces } from "./cloud-places";
import { DropActions } from "./drop-actions";
import { DeleteItems } from "./delete-items";
import { request, type Preferences, type Identity } from "@panasms/client";
import { DialogContent } from "@panasms/ui";
import { useQueryValue } from "@panasms/navigation";
import { useNavigate, useSearchParams } from "react-router-dom";
import { tr, locale } from "./i18n";
import { FolderPermissions, PermissionsMenuAction } from "./folder-permissions";
import { useGit, GitPanel, GitStatus } from "./git-folders";
import { archiveSource, displayPath, folderTarget, rarFolder, resolveAddress } from "./archive-folder";
import { FileVisual } from "./file-visual";
import {
  deviceVolumes,
  singleVolume,
  useVolumeAccess,
  volumeMountParams,
  type Removable,
} from "@panasms/removable";
import { modules, registerModule } from "@panasms/runtime";
import { mdiPinOutline, mdiPinOffOutline, mdiUsbFlashDriveOutline, mdiGoogleDrive, mdiDropbox, mdiCloudPlusOutline, mdiMicroSd, mdiFolderOutline, mdiHomeOutline, mdiHarddisk, mdiFolderNetworkOutline, mdiTrashCanOutline, mdiArrowLeft, mdiArrowRight, mdiArrowUp, mdiRefresh, mdiViewGridOutline, mdiFormatListBulleted, mdiFolderPlusOutline, mdiUpload, mdiDownload, mdiEyeOutline, mdiPencilOutline, mdiContentCopy, mdiContentCut, mdiContentPaste, mdiRestore, mdiDeleteOutline, mdiShareVariantOutline, mdiClose, mdiEyeOffOutline, mdiChevronRight, mdiCheckboxMultipleMarkedOutline, mdiChevronDown, mdiFolderMoveOutline } from "@mdi/js";
import * as Dialog from "@radix-ui/react-dialog";
import { useEffect, useId, useLayoutEffect, useRef, useState, type ComponentType, type DragEvent, type KeyboardEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { managed, OperationButton } from "@panasms/operations";
import { Button, Icon, Notice, bytes } from "@panasms/ui";
type Entry = {
  revision?: string;
  git?: boolean;
  name: string;
  path: string;
  directory: boolean;
  link: boolean;
  size: number;
  modified: number;
  // Trash only: where the item was before deletion and when it was deleted, when known.
  original?: string;
  deleted?: number;
};
const parentFolder = (path: string) => path.slice(0, path.lastIndexOf("/")) || "/";
type Place = {
  name: string;
  path: string;
  kind: "home" | "device" | "trash" | "cloud";
  provider?: string;
  network?: boolean;
};
type Listing = {
  roots: string[];
  places: Place[];
  path?: string;
  entries: Entry[];
  trashRoots?: string[];
  freeBytes?: number;
  readOnly?: boolean;
};
type ViewerProps = {
  entry: Entry; siblings: Entry[]; readOnly: boolean;
  open: (e: Entry) => void; close: () => void; saved: () => Promise<void>;
};
type Contribution = { fileViewer?: { accepts: (name: string) => boolean; component: ComponentType<ViewerProps> } };

function ViewerSession({ viewer: Viewer, folder, ...props }: Omit<ViewerProps, "saved"> & { viewer: ComponentType<ViewerProps>; folder: string }) {
  const q = useQueryClient();
  const live = useRef(false);
  const [refresh, setRefresh] = useState<string | null>(null);
  useLayoutEffect(() => { live.current = true; return () => { live.current = false; }; }, []);

  async function saved() {
    const queryKey = ["files", folder];
    if (live.current) setRefresh("");
    // An earlier save may complete while another editor owns this folder. Only its target revision is stale.
    q.setQueryData<Listing>(queryKey, listing => listing && ({
      ...listing, entries: listing.entries.map(e => e.path === props.entry.path ? {...e, revision: undefined} : e),
    }));
    try {
      await q.invalidateQueries({queryKey, exact: true}, {throwOnError: true});
      if (live.current) props.close();
    } catch (error) {
      if (live.current) setRefresh((error as Error).message || tr("viewer.unavailable"));
    }
  }
  if (refresh !== null) return <div className="panel" role="status">
    {refresh ? <><Notice error>{refresh}</Notice><Button onClick={() => void saved()}>{tr("retry_9e506acb")}</Button></> : tr("loading_b6819e91")}
    <Button onClick={props.close}>{tr("viewer.back")}</Button>
  </div>;
  return <Viewer {...props} saved={saved} />;
}
function moveSidebarFocus(event: KeyboardEvent<HTMLElement>) {
  if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
  const button = event.target;
  if (!(button instanceof HTMLButtonElement) || !button.matches(".file-tree-link, .file-tree-toggle")) return;
  const row = button.closest(".file-tree-row");
  if (!row) return;
  const toggle = row.querySelector<HTMLButtonElement>(".file-tree-toggle");
  const expanded = toggle?.getAttribute("aria-expanded") === "true";
  switch (event.key) {
    case "ArrowRight":
      event.preventDefault();
      if (!expanded) toggle?.click();
      else row.parentElement?.querySelector<HTMLButtonElement>(
        ":scope > .file-tree-children > li > .file-tree-row > .file-tree-link:enabled",
      )?.focus();
      return;
    case "ArrowLeft":
      event.preventDefault();
      if (expanded) toggle?.click();
      else row.closest(".file-tree-children")?.parentElement
        ?.querySelector<HTMLButtonElement>(":scope > .file-tree-row > .file-tree-link:enabled")?.focus();
      return;
    case "Home":
    case "End":
    case "ArrowUp":
    case "ArrowDown": {
      event.preventDefault();
      const links = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>(".file-tree-link:enabled"));
      const index = links.findIndex(link => row.contains(link));
      if (event.key === "Home") links[0]?.focus();
      else if (event.key === "End") links.at(-1)?.focus();
      else if (index >= 0) links[index + (event.key === "ArrowUp" ? -1 : 1)]?.focus();
    }
  }
}

export function FilesPage() {
  const session = useQuery({
    queryKey: ["session"],
    queryFn: () => request<Identity>("session"),
  });
  const access = useVolumeAccess();
  const cloud = useCloudPlaces();
  const q = useQueryClient();
  type FilePreferences = Preferences & { filePins?: string[] };
  const preferences = useQuery({ queryKey: ["preferences"], queryFn: () => request<FilePreferences>("preferences") });
  const pins = preferences.data?.filePins ?? [];
  const savePins = useMutation({
    scope: { id: "preferences" },
    mutationFn: async (folder: string) => {
      const current = await request<FilePreferences>("preferences");
      const before = current.filePins ?? [];
      return request<FilePreferences>("preferences", "PUT", { ...current, filePins: before.includes(folder) ? before.filter(p => p !== folder) : [...before, folder] });
    },
    onSuccess: p => q.setQueryData(["preferences"], p),
    onError: e => setError(e.message),
  });
  const pinAction = (folder: string, disabled = false) => !folder.startsWith("arc:") && <Button aria-label={tr(pins.includes(folder) ? "pins.remove" : "pins.add")} title={tr(pins.includes(folder) ? "pins.remove" : "pins.add")} disabled={disabled || preferences.isPending || !!preferences.error || savePins.isPending || (!pins.includes(folder) && pins.length >= 64)} onClick={() => { savePins.mutate(folder); setMenu(null); }}><Icon path={pins.includes(folder) ? mdiPinOffOutline : mdiPinOutline} /></Button>;
  const browserNavigate = useNavigate();
  const [folderParams, setFolderParams] = useSearchParams();
  const path = folderParams.get("path") ?? "";
  const [deleting, setDeleting] = useState<{
    items: Entry[];
    inTrash: boolean;
  } | null>(null);
  const [transferDialog, setTransferDialog] = useState<{
    kind: "copy" | "move";
    items: Entry[];
  } | null>(null);
  const [destination, setDestination] = useState("");
  const [clipboard, setClipboard] = useState<{kind: "copy" | "move"; items: Entry[]} | null>(null);
  const [dragging, setDragging] = useState(false);
  // On a phone the places tree is folded away until asked for.
  const [placesOpen, setPlaces] = useState(false);
  const placesSwitch = useRef<HTMLButtonElement>(null);
  const sidebar = useRef<HTMLElement>(null);
  const lastPlace = useRef<HTMLButtonElement | null>(null);
  useLayoutEffect(() => {
    if (!placesOpen || document.activeElement !== placesSwitch.current) return;
    const previous = lastPlace.current;
    lastPlace.current = null;
    if (previous?.isConnected && !previous.disabled) previous.focus();
    else sidebar.current?.querySelector<HTMLButtonElement>('.file-tree-link[aria-current="page"]')?.focus();
  }, [placesOpen]);
  const [error, setError] = useState("");
  const [sort, setSort] = useQueryValue("sort", "name", [
    "name",
    "size",
    "modified",
  ]);
  const [preview, setPreview] = useState<Entry | null>(null);
  const [viewerFile, setViewerFile] = useQueryValue("file");
  const [view, setView] = useQueryValue("view", "list", ["list", "grid"]);
  const [hiddenValue, setHiddenValue] = useQueryValue("hidden", "0", [
    "0",
    "1",
  ]);
  const hidden = hiddenValue === "1";
  const setHidden = (value: boolean) => setHiddenValue(value ? "1" : "0");
  const [permissionTargets, setPermissionTargets] = useState<string[] | null>(
    null,
  );
  const [focusedPath, setFocusedPath] = useState("");
  const typeahead = useRef({ text: "", time: 0 });
  const [selection, setSelection] = useState<string[]>([]);
  const [editing, setEditing] = useState(false);
  const [address, setAddress] = useState("");
  const [menu, setMenu] = useState<{
    x: number;
    y: number;
    kind: "folder" | "item" | "drop";
    items?: Entry[];
    destination?: string;
  } | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const dragged = useRef<Entry[]>([]);
  const [dropTarget, setDropTarget] = useState("");
  const dragDepth = useRef(0);
  const uploadInput = useRef<HTMLInputElement>(null);
  const addressInput = useRef<HTMLInputElement>(null);
  const addressRequest = useRef<AbortController | null>(null);
  const [resolvingAddress, setResolvingAddress] = useState(false);
  const anchor = useRef<string | null>(null);
  const deviceView = path.startsWith("device:");
  const archive = archiveSource(path);
  const archiveRoot = path.split("/")[0];
  const cloudView = path.startsWith("cloud:");
 const git = useGit(path);
  const devicesQuery = useQuery({
    queryKey: ["management-storage", "all"],
    queryFn: () =>
      managed<{
        devices: Removable[];
      }>("storage-options"),
    refetchInterval: 10000,
  });
  const devices = devicesQuery.data?.devices ?? [];
  const removable = devices.filter((d) => d.ejectable);
  const selectedDevice = removable.find((d) => "device:" + d.path === path);
  const data = useQuery({
    enabled: !deviceView,
    queryKey: ["files", path],
    queryFn: ({ signal }) => listFolder<Listing>(path, signal),
    refetchInterval: cloudView || archive ? false : 10000,
  });
  const locations = useQuery({
    queryKey: ["file-places"],
    queryFn: () => managed<Listing>("files"),
    refetchInterval: 10000,
  });
  const allPlaces: Place[] = [...(locations.data?.places ?? data.data?.places ?? []), ...cloud.places].map(
    (place) => ({
      ...place,
      name:
        place.kind === "home"
          ? tr("server_f76b7ba107bc")
          : place.kind === "trash"
            ? tr("trash_d9e801f1")
            : place.path === "/"
              ? tr("server_3ac98f278c8c")
              : place.name,
    }),
  );
  const removablePoints = new Set(
    removable.flatMap((d) =>
      deviceVolumes(d, devices).flatMap((v) => v.mountpoints ?? []),
    ),
  );
  const places = allPlaces.filter((p) => !removablePoints.has(p.path));
  const roots = [...(locations.data?.roots ?? data.data?.roots ?? []), ...cloud.places.map(p => p.path)];
  const physicalPath = displayPath(path);
  const readOnly = !!data.data?.readOnly || (!!archive && !data.isSuccess);
  const root = [...roots]
    .sort((a, b) => b.length - a.length)
    .find((r) => physicalPath === r || physicalPath.startsWith(r.replace(/\/$/, "") + "/"));
  const entries = [...(data.data?.entries ?? [])]
    .filter((e) => path === "trash:" || hidden || !e.name.startsWith("."))
    .sort(
      (a, b) =>
        Number(b.directory) - Number(a.directory) ||
        (sort === "name"
          ? a.name.localeCompare(b.name, locale(), { numeric: true })
          : sort === "size"
            ? b.size - a.size
            : (b.deleted ?? b.modified) - (a.deleted ?? a.modified)),
    );
  const selected = entries.filter((e) => selection.includes(e.path));
  const single = selected.length === 1 ? selected[0] : undefined;
  const trashRoot = (
    data.data?.trashRoots ??
    locations.data?.trashRoots ??
    []
  ).find((p) => path === p || path.startsWith(p + "/"));
  const inTrash = path === "trash:" || !!trashRoot;
  async function prepareVolume(volume: Removable) {
    const point = await access.open(volume);
    await Promise.all([
      q.invalidateQueries({ queryKey: ["file-places"] }),
      q.invalidateQueries({ queryKey: ["files"] }),
      q.invalidateQueries({ queryKey: ["management-storage"] }),
      q.invalidateQueries({ queryKey: ["jobs"] }),
    ]);
    return point;
  }
  async function enterVolume(volume: Removable) {
    try {
      navigate(await prepareVolume(volume));
    } catch (e) {
      setError((e as Error).message);
    }
  }
  function enterDevice(device: Removable) {
    const single = singleVolume(device, devices);
    if (single) void enterVolume(single);
    else navigate("device:" + device.path);
  }
  useLayoutEffect(() => () => addressRequest.current?.abort(), [path, viewerFile, preview, editing]);
  function navigate(next: string, origin?: HTMLButtonElement) {
    addressRequest.current?.abort();
    if (path !== next || viewerFile) {
      setFolderParams(current => {
        const updated = new URLSearchParams(current);
        updated.delete("file");
        if (next) updated.set("path", next); else updated.delete("path");
        return updated;
      });
    }
    setEditing(false);
    if (placesOpen && origin && sidebar.current?.contains(origin) && sidebar.current.contains(document.activeElement)) {
      lastPlace.current = origin;
      placesSwitch.current?.focus();
    }
    setPlaces(false);
  }
  useEffect(() => {
    setSelection([]);
    setPreview(null);
    setEditing(false);
    anchor.current = null;
    setMenu(null);
    setError("");
    setAddress(displayPath(path));
  }, [path]);
  useEffect(() => {
    if (editing) addressInput.current?.select();
  }, [editing]);
  useEffect(() => {
    if (!menu) return;
    const origin =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    menuRef.current?.focus();
    if (menuRef.current) {
      const box = menuRef.current.getBoundingClientRect();
      menuRef.current.style.left = `${Math.max(8, Math.min(menu.x, innerWidth - box.width - 8))}px`;
      menuRef.current.style.top = `${Math.max(8, Math.min(menu.y, innerHeight - box.height - 8))}px`;
    }
    const popup = menuRef.current;
    const close = () => setMenu(null);
    // A dialog opened from a menu action is rendered outside the menu but is part
    // of its React subtree: closing the menu would discard the dialog. Keep the
    // menu mounted and hidden until that dialog closes.
    const dialogOpen = () => !!popup?.querySelector('[aria-haspopup="dialog"][data-state="open"]');
    const outside = (event: PointerEvent) => { if (!dialogOpen() && !popup?.contains(event.target as Node)) close(); };
    const resized = () => { if (!dialogOpen()) close(); };
    const dialogs = new MutationObserver((records) => {
      if (!popup) return;
      if (dialogOpen()) popup.style.visibility = "hidden";
      else if (records.some((record) => record.oldValue === "open")) close();
    });
    if (popup) dialogs.observe(popup, { subtree: true, attributes: true, attributeFilter: ["data-state"], attributeOldValue: true });
    const observer = new ResizeObserver(() => { if (!popup) return; const box = popup.getBoundingClientRect(); popup.style.left = `${Math.max(8, Math.min(menu.x, innerWidth - box.width - 8))}px`; popup.style.top = `${Math.max(8, Math.min(menu.y, innerHeight - box.height - 8))}px`; });
    if (popup) observer.observe(popup);
    window.addEventListener("pointerdown", outside);
    window.addEventListener("resize", resized);
    return () => {
      window.removeEventListener("pointerdown", outside);
      observer.disconnect();
      dialogs.disconnect();
      window.removeEventListener("resize", resized);
      if (
        origin?.isConnected &&
        (document.activeElement === document.body ||
          popup?.contains(document.activeElement))
      )
        origin.focus();
    };
  }, [menu]);
  function choose(
    e: Entry,
    event: {
      ctrlKey: boolean;
      metaKey: boolean;
      shiftKey: boolean;
    },
  ) {
    if (event.shiftKey && anchor.current) {
      const from = entries.findIndex((v) => v.path === anchor.current),
        to = entries.indexOf(e);
      setSelection(
        entries
          .slice(Math.max(0, Math.min(from, to)), Math.max(from, to) + 1)
          .map((v) => v.path),
      );
    } else if (event.ctrlKey || event.metaKey)
      setSelection((s) =>
        s.includes(e.path) ? s.filter((p) => p !== e.path) : [...s, e.path],
      );
    else setSelection([e.path]);
    anchor.current = e.path;
  }
  const handlers = modules().flatMap(m => (m as Contribution).fileViewer ?? []);
  const viewed = entries.find(e => e.path === viewerFile && !e.directory && !e.link);
  const Viewer = viewed && handlers.find(h => h.accepts(viewed.name))?.component;
  function open(e: Entry) {
    if (e.link) return;
    const folder = folderTarget(e);
    if (folder) navigate(folder);
    else if (handlers.some(h => h.accepts(e.name))) { setSelection([e.path]); setViewerFile(e.path); }
    else {
      if (viewerFile) setViewerFile("");
      setPreview(e);
    }
  }
  const canUpload =
    !!path && !readOnly && !deviceView && !inTrash && !data.error && !data.isPending;
  function remember(kind: "copy" | "move") {
    if (!selected.length || selected.some(e => e.link) || (kind === "move" && (readOnly || inTrash))) return;
    setClipboard({kind, items: [...selected]});
    setMenu(null);
  }
  const canPaste = !!clipboard && canUpload && clipboard.items.every(e => !e.directory || !displayPath(path).startsWith(displayPath(e.path) + "/") && displayPath(path) !== displayPath(e.path)) && !(clipboard.kind === "move" && clipboard.items.some(e => parentFolder(e.path) === path));
  function pasteItems() {
    if (!clipboard || !canPaste) return;
    enqueueFiles(q, clipboard.kind, clipboard.items, path);
    if (clipboard.kind === "move") setClipboard(null);
    setMenu(null);
  }
  const pasteButton = <Button aria-label={tr("archive.paste")} title={tr("archive.paste")} disabled={!canPaste} onClick={pasteItems}><Icon path={mdiContentPaste} /></Button>;
  useEffect(() => {
    const prevent = (e: globalThis.DragEvent) => {
      if (e.dataTransfer?.types.includes("Files")) e.preventDefault();
    };
    window.addEventListener("dragover", prevent);
    window.addEventListener("drop", prevent);
    return () => {
      window.removeEventListener("dragover", prevent);
      window.removeEventListener("drop", prevent);
    };
  }, []);
  function upload(files: File[]) {
    if (canUpload) enqueueUpload(q, files, path);
  }
  function dropFiles(e: DragEvent<HTMLDivElement>) {
    if (!e.dataTransfer.types.includes("Files")) return;
    e.preventDefault();
    e.stopPropagation();
    dragDepth.current = 0;
    setDragging(false);
    if (!canUpload) {
      setError(tr("open_an_accessible_folder_to_upload_files_b4cfcaa0"));
      return;
    }
    if (
      Array.from(e.dataTransfer.items).some(
        (item) => item.webkitGetAsEntry?.()?.isDirectory,
      )
    ) {
      setError(
        tr("drag_files_individually_folder_uploads_are_not_sup_7fb9a618"),
      );
      return;
    }
    void upload(Array.from(e.dataTransfer.files));
  }
  function canMoveTo(destination: string) {
    return (
      !!destination && !rarFolder(destination) &&
      !inTrash &&
      dragged.current.length > 0 &&
      dragged.current.every(
        (item) =>
          !item.link &&
          item.path !== destination &&
          !destination.startsWith(item.path + "/") &&
          item.path !== destination.replace(/\/$/, "") + "/" + item.name,
      )
    );
  }
  function startMove(event: DragEvent, entry: Entry) {
    const items = selection.includes(entry.path) ? selected : [entry];
    if (inTrash || items.some((item) => item.link)) {
      event.preventDefault();
      return;
    }
    dragged.current = items;
    setSelection(items.map((item) => item.path));
    setMenu(null);
    event.dataTransfer.effectAllowed = readOnly ? "copy" : "copyMove";
    event.dataTransfer.setData("application/x-panasms-files", "move");
  }
  function overFolder(event: DragEvent, destination: string) {
    if (!event.dataTransfer.types.includes("application/x-panasms-files"))
      return;
    event.preventDefault();
    event.stopPropagation();
    const allowed = canMoveTo(destination);
    event.dataTransfer.dropEffect = allowed ? (readOnly ? "copy" : "move") : "none";
    setDropTarget(allowed ? destination : "");
  }
  async function dropMove(event: DragEvent, destination: string) {
    if (!event.dataTransfer.types.includes("application/x-panasms-files"))
      return;
    event.preventDefault();
    event.stopPropagation();
    setDropTarget("");
    if (!canMoveTo(destination)) return;
    const items = [...dragged.current];
    dragged.current = [];
    setMenu({ kind: "drop", x: event.clientX, y: event.clientY, items, destination });
  }

  const folderDrop = (destination: string) => ({
    onDragOver: (event: DragEvent) => overFolder(event, destination),
    onDragLeave: () => setDropTarget(""),
    onDrop: (event: DragEvent) => void dropMove(event, destination),
  });
  // Each original folder gets its own background batch, so conflicts are asked per destination.
  function restoreItems(items: Entry[]) {
    const groups = new Map<string, Entry[]>();
    for (const item of items) {
      if (!item.original) continue;
      const folder = parentFolder(item.original);
      groups.set(folder, [...(groups.get(folder) ?? []), item]);
    }
    for (const [folder, group] of groups) enqueueRestore(q, group, folder);
  }
  const action = (name: string, label: string, icon: string, destination = single?.path) => (
    <OperationButton
      key={name + single?.path}
      icon={icon}
      label={label}
      actions={[name]}
      disabled={!single || single.link || readOnly}
      initial={{ target: single?.path, destination }}
      context={
        single
          ? [{ key: "target", label: tr("item_1f85d203"), value: displayPath(single.path) }]
          : []
      }
      autoReview
    />
  );
  const itemActions = (
    <>
      <Button
        title={tr("open_1259571a")}
        aria-label={tr("open_1259571a")}
        disabled={!single || single.link}
        onClick={() => single && open(single)}
      >
        <Icon path={mdiEyeOutline} />
      </Button>
      {single && !single.directory && !single.link ? (
        <a
          className="button"
          title={tr("download_fe8f79f2")}
          aria-label={tr("download_fe8f79f2")}
          href={
            "/api/v1/files/content?target=" + encodeURIComponent(single.path)
          }
        >
          <Icon path={mdiDownload} />
        </a>
      ) : (
        <Button
          title={tr("download_file_b421556b")}
          aria-label={tr("download_file_b421556b")}
          disabled
        >
          <Icon path={mdiDownload} />
        </Button>
      )}
      {!inTrash &&
        action("file.rename", tr("rename_715e8f0c"), mdiPencilOutline)}
      {(["copy", "move"] as const)
        .filter((kind) => kind !== "move" || !inTrash)
        .map((kind) => (
          <Button
            key={kind}
            title={tr(
              kind === "copy" ? "copy_to_40d0eeb3" : "move_to_44eb7965",
            )}
            aria-label={tr(
              kind === "copy" ? "copy_to_40d0eeb3" : "move_to_44eb7965",
            )}
            disabled={!selected.length || selected.some((e) => e.link) || (kind === "move" && readOnly)}
            onClick={() => {
              setTransferDialog({ kind, items: [...selected] });
              setDestination("");
              setMenu(null);
            }}
          >
            <Icon path={kind === "copy" ? mdiContentCopy : mdiContentCut} />
          </Button>
        ))}
      {inTrash && (
        <Button
          title={tr("trash.restore")}
          aria-label={tr("trash.restore")}
          disabled={!selected.length || selected.some((e) => e.link || !e.original)}
          onClick={() => {
            restoreItems([...selected]);
            setMenu(null);
            setSelection([]);
          }}
        >
          <Icon path={mdiRestore} />
        </Button>
      )}
      {inTrash &&
        action("file.restore", tr("restore_to_f1fd2c89"), mdiFolderMoveOutline, single?.original ?? single?.path)}
      <Button
        title={tr("delete.title")}
        aria-label={tr("delete.title")}
        disabled={readOnly || !selected.length || selected.some((e) => e.link)}
        onClick={() => {
          setDeleting({ items: [...selected], inTrash: inTrash || cloudView || !!archive });
          setMenu(null);
        }}
      >
        <Icon path={inTrash ? mdiDeleteOutline : mdiTrashCanOutline} />
      </Button>
    </>
  );
  function breadcrumbs(location: string): string[] {
    const source = archiveSource(location);
    if (source) {
      const parts = location.split("/");
      return [...breadcrumbs(parentFolder(source)), ...parts.map((_, i) => parts.slice(0,i+1).join("/"))];
    }
    if (!root) return [];
    const parts = location.slice(root.length).split("/").filter(Boolean);
    return [root, ...parts.map((_, i) => root.replace(/\/$/, "") + "/" + parts.slice(0,i+1).join("/"))];
  }
  const crumbPaths = breadcrumbs(path);
  if (viewerFile && viewed && Viewer) return <ViewerSession key={viewed.path} viewer={Viewer} folder={path} entry={viewed}
    siblings={entries.filter(e => !e.directory && !e.link)} readOnly={readOnly || inTrash || rarFolder(path)}
    open={open} close={() => setViewerFile("")} />;
  if (viewerFile) return <div className="panel" role="status">{data.error ? <Notice error>{data.error.message} <Button onClick={() => void data.refetch()}>{tr("retry_9e506acb")}</Button></Notice> : tr(data.isPending ? "loading_b6819e91" : "viewer.unavailable")} <Button onClick={() => setViewerFile("")}>{tr("viewer.back")}</Button></div>;
  return (
    <>
      {deleting && (
        <DeleteItems
          {...deleting}
          onClose={() => setDeleting(null)}
          onRemoved={(paths) =>
            setSelection((old) => old.filter((p) => !paths.includes(p)))
          }
        />
      )}
      {transferDialog && (
        <Dialog.Root
          open
          onOpenChange={(open) => {
            if (!open) setTransferDialog(null);
          }}
        >
          <Dialog.Portal>
            <Dialog.Overlay className="dialog-overlay" />
            <DialogContent
              className="dialog file-destination-dialog"
              header={
                <>
                  {" "}
                  <Dialog.Title>
                    {tr(
                      transferDialog.kind === "copy"
                        ? "copy_to_40d0eeb3"
                        : "move_to_44eb7965",
                    )}
                  </Dialog.Title>
                  <Dialog.Description>
                    {tr("task.chooseDestination", {
                      count: transferDialog.items.length,
                    })}
                  </Dialog.Description>{" "}
                </>
              }
              footer={
                <div className="actions">
                  <Button
                    className="primary"
                    disabled={
                      !destination || rarFolder(destination) ||
                      transferDialog.items.some(
                        (item) =>
                          destination === item.path ||
                          destination.startsWith(item.path + "/") ||
                          (destination ===
                            item.path.slice(0, item.path.lastIndexOf("/")) &&
                            transferDialog.kind === "move"),
                      )
                    }
                    onClick={() => {
                      enqueueFiles(
                        q,
                        transferDialog.kind,
                        transferDialog.items,
                        destination,
                      );
                      setTransferDialog(null);
                      setSelection([]);
                    }}
                  >
                    {tr(
                      transferDialog.kind === "copy"
                        ? "task.copy"
                        : "task.move",
                    )}
                  </Button>
                  <Button onClick={() => setTransferDialog(null)}>
                    {tr("delete.cancel")}
                  </Button>
                </div>
              }
              variant="form"
              intent="edit"
            >
              <ul className="file-destination-tree">
                {allPlaces
                  .filter((place) => place.kind !== "trash")
                  .map((place) => (
                    <FolderTree
                      key={place.path}
                      folder={place.path}
                      label={place.name}
                      current={destination}
                      writableOnly
                      hidden={hidden}
                      navigate={setDestination}
                      dropTarget=""
                      folderDrop={() => ({
                        onDragOver: () => {},
                        onDragLeave: () => {},
                        onDrop: () => {},
                      })}
                    />
                  ))}
              </ul>
              <p className="file-destination-path">
                {displayPath(destination) || tr("task.noDestination")}
              </p>
            </DialogContent>
          </Dialog.Portal>
        </Dialog.Root>
      )}
      {access.dialog}
      {cloud.dialog}
      <div className="page-heading">
        <div>
          <h1>{tr("files_cdea63f8")}</h1>
          <p className="muted">{tr("folders_and_mounted_storage_bc031f69")}</p>
        </div>
      </div>
      <button
        type="button"
        className="section-switcher file-places-switch"
        ref={placesSwitch}
        aria-expanded={placesOpen}
        onClick={() => setPlaces((open) => !open)}
      >
        <Icon path={mdiFolderOutline} />
        <span className="section-label">{tr("places_and_devices_2859156d")}</span>
        <span className="section-chevron">
          <Icon path={mdiChevronDown} />
        </span>
      </button>
      <div
        className="file-manager"
        data-places={placesOpen ? "open" : "closed"}
        onKeyDown={(e) => {
          if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.target instanceof HTMLElement && !e.target.closest('input,textarea,[contenteditable],[role="dialog"]') && !window.getSelection()?.toString()) {
            const key=e.key.toLowerCase();
            if ((key === "c" || key === "x") && selected.length) {
              e.preventDefault(); remember(key === "c" ? "copy" : "move");
            } else if (key === "v" && canPaste) { e.preventDefault(); pasteItems(); }
          }
          if (e.key === "Escape") {
            setMenu(null);
            setEditing(false);
            setSelection([]);
          }
          if ((e.ctrlKey || e.metaKey) && e.key === "l") {
            e.preventDefault();
            addressRequest.current?.abort();
            setAddress(displayPath(path));
            setEditing(true);
          }
        }}
      >
        <aside
          className="file-sidebar"
          ref={sidebar}
          onKeyDown={moveSidebarFocus}
          aria-label={tr("places_and_devices_2859156d")}
        >
          <h3>{tr("places_a6615904")}</h3>
          <button
            className={!path ? "active" : ""}
            onClick={(event) => navigate("", event.currentTarget)}
          >
            <Icon path={mdiFolderOutline} />
            <span>{tr("all_places_d0a7b29c")}</span>
          </button>
          <ul className="file-tree">
            {places
              .filter((p) => p.kind === "home")
              .map((p) => (
                <FolderTree
                  key={p.path}
                  folder={p.path}
                  label={p.name}
                  icon={mdiHomeOutline}
                  current={path}
                  hidden={hidden}
                  navigate={navigate}
                  dropTarget={dropTarget}
                  folderDrop={folderDrop}
                />
              ))}
          </ul>
          <ul className="file-tree">
            {cloud.places.map(p => <FolderTree key={p.path} folder={p.path} label={p.name} icon={p.provider === "google" ? mdiGoogleDrive : mdiDropbox} current={path} hidden={hidden} navigate={navigate} dropTarget={dropTarget} folderDrop={folderDrop} />)}
          </ul>
          <button onClick={cloud.connect}><Icon path={mdiCloudPlusOutline} /><span>{tr("cloud.connect")}</span></button>
          {pins.length > 0 && <><h3>{tr("pins.title")}</h3><ul className="file-tree">{pins.map(folder => <FolderTree key={folder} folder={folder} label={allPlaces.find(p => p.path === folder)?.name || folder.split("/").filter(Boolean).at(-1) || folder} icon={mdiFolderOutline} current={path} hidden={hidden} navigate={navigate} dropTarget={dropTarget} folderDrop={folderDrop} onUnpin={() => savePins.mutate(folder)} unpinDisabled={savePins.isPending} />)}</ul></>}
          <button
            className={inTrash ? "active" : ""}
            onClick={(event) => navigate("trash:", event.currentTarget)}
          >
            <Icon path={mdiTrashCanOutline} />
            <span>{tr("trash_d9e801f1")}</span>
          </button>
          <h3>{tr("devices_7ab03d60")}</h3>
          <ul className="file-tree">
            {removable.map((device) => (
              <DeviceTree
                key={device.path}
                device={device}
                devices={devices}
                current={path}
                hidden={hidden}
                navigate={navigate}
                dropTarget={dropTarget}
                folderDrop={folderDrop}
                prepare={prepareVolume}
              />
            ))}
            {places
              .filter((p) => p.kind === "device")
              .map((p) => (
                <FolderTree
                  key={p.path}
                  folder={p.path}
                  label={p.name}
                  icon={p.network ? mdiFolderNetworkOutline : mdiHarddisk}
                  current={path}
                  hidden={hidden}
                  navigate={navigate}
                  dropTarget={dropTarget}
                  folderDrop={folderDrop}
                />
              ))}
          </ul>
          {!removable.length && !places.some((p) => p.kind === "device") && (
            <p className="small muted">
              {tr("no_accessible_mounted_volumes_6bc3ed78")}
            </p>
          )}
        </aside>
        <div className="file-main">
          <div className="file-navigation">
            <Button
              title={tr("back_f6dab074")}
              aria-label={tr("back_f6dab074")}
              onClick={() => browserNavigate(-1)}
            >
              <Icon path={mdiArrowLeft} />
            </Button>
            <Button
              title={tr("forward_5729ed0a")}
              aria-label={tr("forward_5729ed0a")}
              onClick={() => browserNavigate(1)}
            >
              <Icon path={mdiArrowRight} />
            </Button>
            <Button
              title={tr("up_one_level_25ee7583")}
              aria-label={tr("up_one_level_25ee7583")}
              disabled={!root || path === root}
              onClick={() => {
                const parent = parentFolder(archive && path === archiveRoot ? archive : path);
                navigate(
                  trashRoot &&
                    (parent === trashRoot ||
                      /^\d{19,}-[a-z0-9_]{8}$/.test(
                        parent.slice(trashRoot.length + 1),
                      ))
                    ? "trash:"
                    : parent,
                );
              }}
            >
              <Icon path={mdiArrowUp} />
            </Button>
            <Button
              title={tr("refresh_c2f668e5")}
              aria-label={tr("refresh_c2f668e5")}
              onClick={() => {
                void data.refetch(); if(path.startsWith("/")) void git.refetch();
                void locations.refetch();
              }}
            >
              <Icon path={mdiRefresh} />
            </Button>
            {editing ? (
              <form
                className="file-address"
                onSubmit={(e) => {
                  e.preventDefault();
                  addressRequest.current?.abort();
                  const request = new AbortController();
                  addressRequest.current = request;
                  setResolvingAddress(true);
                  request.signal.addEventListener("abort", () => setResolvingAddress(false), { once: true });
                  void resolveAddress(address.trim().replace(/\/+$/, "") || "/",
                    async folder => {
                      request.signal.throwIfAborted();
                      return (await listFolder<Listing>(folder, request.signal)).entries;
                    })
                    .then(folder => { if (!request.signal.aborted) navigate(folder); })
                    .catch(e => { if (!request.signal.aborted) setError((e as Error).message); })
                    .finally(() => { if (addressRequest.current === request) { addressRequest.current = null; setResolvingAddress(false); } });
                }}
              >
                <input
                  ref={addressInput}
                  aria-label={tr("folder_path_b03fafe2")}
                  value={address}
                  onChange={(e) => { addressRequest.current?.abort(); setAddress(e.target.value); }}
                />
                {resolvingAddress && <span role="status">{tr("loading_b6819e91")}</span>}
              </form>
            ) : (
              <nav
                className="file-breadcrumbs"
                aria-label={tr("current_folder_de813f16")}
              >
                {!path ? (
                  <span>{tr("all_places_d0a7b29c")}</span>
                ) : path === "trash:" ? (
                  <span>{tr("trash_d9e801f1")}</span>
                ) : deviceView ? (
                  <span>
                    {selectedDevice?.model?.trim() ||
                      selectedDevice?.name ||
                      tr("device_disconnected_03b2f26c")}
                  </span>
                ) : (
                  crumbPaths.map((p, i) => (
                    <span key={p}>
                      {i > 0 && <Icon path={mdiChevronRight} />}
                      <button
                        {...folderDrop(p)}
                        className={dropTarget === p ? "file-move-target" : ""}
                        onClick={() => navigate(p)}
                        title={displayPath(p)}
                      >
                        {i === 0
                          ? allPlaces.find((v) => v.path === p)?.name || p
                          : displayPath(p).split("/").at(-1)}
                      </button>
                    </span>
                  ))
                )}
              </nav>
            )}
            <Button
              title={tr("enter_path_ctrl_l_0fbbc6a5")}
              aria-label={tr("enter_path_b6a0717e")}
              onClick={() => {
                setAddress(displayPath(path));
                setEditing((v) => !v);
              }}
            >
              <Icon path={mdiPencilOutline} />
            </Button>
          </div>
          {data.data?.readOnly && archive && <Notice>{tr("archive.readOnly")}</Notice>}
          <GitPanel key={path} onSwitched={navigate} state={git.data?.git} error={git.error} refresh={()=>{void git.refetch();}} />
          <div
            className="file-toolbar"
            aria-label={tr("file_actions_90dbb13a")}
          >
            {!!path && !deviceView && (
              <>
                <OperationButton
                  icon={mdiFolderPlusOutline}
                  label={tr("create_folder_944b559c")}
                  actions={["file.mkdir"]}
                  initial={{ parent: path }}
                  disabled={deviceView || readOnly || inTrash || !path || !!data.error}
                />
                <Button
                  title={tr("upload_file_6212feb0")}
                  aria-label={tr("upload_file_6212feb0")}
                  disabled={!canUpload}
                  onClick={() => uploadInput.current?.click()}
                >
                  <Icon path={mdiUpload} />
                </Button>
                <input
                  ref={uploadInput}
                  type="file"
                  multiple
                  hidden
                  onChange={(e) => {
                    if (e.target.files) void upload(Array.from(e.target.files));
                    e.target.value = "";
                  }}
                />
                {itemActions}
                {clipboard && pasteButton}
                <span className="file-toolbar-spacer" />
                {pinAction(path, inTrash || !path || !!data.error || data.isPending)}
                <FolderPermissions
                  key={path}
                  path={path}
                  disabled={!!archive || deviceView || cloudView || inTrash || !path}
                />
                {session.data?.role === "admin" && (
                  <Button
                    title={tr("share_folder")}
                    aria-label={tr("share_folder")}
                    disabled={!!archive || cloudView || inTrash || !path}
                    onClick={() =>
                      browserNavigate(
                        "/sharing?folder=" + encodeURIComponent(path),
                      )
                    }
                  >
                    <Icon path={mdiShareVariantOutline} />
                  </Button>
                )}
              </>
            )}

            <Button
              title={
                hidden
                  ? tr("hide_hidden_files_1019f837")
                  : tr("show_hidden_files_d8786d06")
              }
              aria-label={tr("hidden_files_f6384287")}
              aria-pressed={hidden}
              onClick={() => setHidden(!hidden)}
            >
              <Icon path={mdiEyeOffOutline} />
            </Button>
            <Button
              title={tr("list_a21729ad")}
              aria-label={tr("list_a21729ad")}
              aria-pressed={view === "list"}
              onClick={() => setView("list")}
            >
              <Icon path={mdiFormatListBulleted} />
            </Button>
            <Button
              title={tr("icons_4f97c256")}
              aria-label={tr("icons_4f97c256")}
              aria-pressed={view === "grid"}
              onClick={() => setView("grid")}
            >
              <Icon path={mdiViewGridOutline} />
            </Button>
            <select
              aria-label={tr("sort_ed030118")}
              title={tr("sort_ed030118")}
              value={sort}
              onChange={(e) => setSort(e.target.value)}
            >
              <option value="name">{tr("by_name_48b527cb")}</option>
              <option value="size">{tr("by_size_2b036b5a")}</option>
              <option value="modified">{tr("by_date_9fb930e4")}</option>
            </select>
          </div>
          {error && <Notice error>{error}</Notice>}
          {data.error && <Notice error>{data.error.message}</Notice>}
          {locations.error && !data.data && (
            <Notice error>{locations.error.message}</Notice>
          )}
          <div
            className={`file-content ${dragging ? "file-drop-active" : ""}`}
            onContextMenu={(event) => {
              event.preventDefault();
              setSelection([]);
              setMenu({
                kind: "folder",
                x: Math.max(
                  8,
                  Math.min(event.clientX, window.innerWidth - 260),
                ),
                y: Math.max(
                  8,
                  Math.min(event.clientY, window.innerHeight - 390),
                ),
              });
            }}
            onDragEnter={(e) => {
              if (e.dataTransfer.types.includes("Files")) {
                e.preventDefault();
                dragDepth.current++;
                setDragging(true);
              }
            }}
            onDragOver={(e) => {
              if (e.dataTransfer.types.includes("Files")) {
                e.preventDefault();
                e.dataTransfer.dropEffect = canUpload ? "copy" : "none";
              }
            }}
            onDragLeave={(e) => {
              if (e.dataTransfer.types.includes("Files")) {
                dragDepth.current = Math.max(0, dragDepth.current - 1);
                if (!dragDepth.current) setDragging(false);
              }
            }}
            onDrop={dropFiles}
            onClick={(e) => {
              if (e.target === e.currentTarget) setSelection([]);
            }}
          >
            {dragging && (
              <div className="file-drop-overlay">
                <Icon path={mdiUpload} />
                <strong>
                  {canUpload
                    ? tr("drop_files_to_upload_993a0092")
                    : tr("open_a_folder_first_4327ac8a")}
                </strong>
                {canUpload && <span>{displayPath(path)}</span>}
              </div>
            )}
            {!path ? (
              <div className="file-places">
                {removable.map((d) => (
                  <button key={d.path} onClick={() => enterDevice(d)}>
                    <Icon
                      path={
                        d.media?.kind === "sd" ? mdiMicroSd : mdiUsbFlashDriveOutline
                      }
                    />
                    <strong>
                      {d.model?.trim() || d.media?.name || d.name}
                    </strong>
                    <small>{bytes(d.size)}</small>
                  </button>
                ))}
                {places.map((p) => (
                  <button key={p.path} onClick={() => navigate(p.path)}>
                    <Icon
                      path={
                        p.kind === "cloud" ? (p.provider === "google" ? mdiGoogleDrive : mdiDropbox) : p.kind === "home"
                          ? mdiHomeOutline
                          : p.kind === "trash"
                            ? mdiTrashCanOutline
                            : p.network
                              ? mdiFolderNetworkOutline
                              : mdiHarddisk
                      }
                    />
                    <strong>{p.name}</strong>
                    <small>
                      {p.kind === "trash"
                        ? tr("deleted_files_33fa378a")
                        : p.kind === "cloud" ? (p.provider === "google" ? "Google Drive" : "Dropbox") : p.path}
                    </small>
                  </button>
                ))}
              </div>
            ) : deviceView ? (
              <div className="file-places">
                {selectedDevice ? (
                  deviceVolumes(selectedDevice, devices).map((v) => (
                    <button key={v.path} onClick={() => void enterVolume(v)}>
                      <Icon path={mdiHarddisk} />
                      <strong>
                        {v.name} · {v.fstype}
                      </strong>
                      <small>{bytes(v.size)}</small>
                    </button>
                  ))
                ) : (
                  <p>{tr("device_disconnected_03b2f26c")}</p>
                )}
                {selectedDevice &&
                  !deviceVolumes(selectedDevice, devices).length && (
                    <p>{tr("no_accessible_file_systems_df581231")}</p>
                  )}
              </div>
            ) : (
              <>
                <div
                  className={view === "grid" ? "file-grid" : "file-list"}
                  role="listbox"
                  aria-label={tr("folder_contents_4c7c9220")}
                  aria-multiselectable="true"
                >
                  {view === "list" && (
                    <div className="file-list-header" aria-hidden="true">
                      <span>{tr("name_3de49828")}</span>
                      <span>{tr("size_98713e88")}</span>
                      <span>{tr(inTrash ? "trash.deleted" : "modified_440e2b5d")}</span>
                    </div>
                  )}
                  {entries.map((e, index) => (
                    <div
                      key={e.path}
                      role="option"
                      aria-selected={selection.includes(e.path)}
                      tabIndex={
                        focusedPath === e.path ||
                        (!entries.some((v) => v.path === focusedPath) &&
                          index === 0)
                          ? 0
                          : -1
                      }
                      onFocus={() => setFocusedPath(e.path)}
                      className={`file-entry ${selection.includes(e.path) ? "selected" : ""} ${dropTarget === e.path ? "file-move-target" : ""}`}
                      draggable={!inTrash && !e.link}
                      onDragStart={(event) => startMove(event, e)}
                      onDragEnd={() => {
                        dragged.current = [];
                        setDropTarget("");
                      }}
                      {...(folderTarget(e) ? folderDrop(folderTarget(e)!) : {})}
                      title={
                        e.link
                          ? tr(
                              "is_a_symbolic_link_navigation_is_unavailable_8e910d29",
                              { v0: e.name },
                            )
                          : e.name
                      }
                      onClick={(event) => choose(e, event)}
                      onDoubleClick={() => open(e)}
                      onKeyDown={(event) => {
                        const nodes = Array.from(
                          event.currentTarget.parentElement!.querySelectorAll<HTMLElement>(
                            '[role="option"]',
                          ),
                        );
                        let nextIndex = -1;
                        if (["ArrowDown", "ArrowRight"].includes(event.key))
                          nextIndex = Math.min(entries.length - 1, index + 1);
                        if (["ArrowUp", "ArrowLeft"].includes(event.key))
                          nextIndex = Math.max(0, index - 1);
                        if (event.key === "Home") nextIndex = 0;
                        if (event.key === "End") nextIndex = entries.length - 1;
                        if (
                          event.key.length === 1 &&
                          event.key !== " " &&
                          !event.ctrlKey &&
                          !event.metaKey &&
                          !event.altKey
                        ) {
                          const now = Date.now();
                          typeahead.current = {
                            text:
                              (now - typeahead.current.time < 700
                                ? typeahead.current.text
                                : "") + event.key.toLocaleLowerCase(),
                            time: now,
                          };
                          nextIndex = entries.findIndex((v) =>
                            v.name
                              .toLocaleLowerCase()
                              .startsWith(typeahead.current.text),
                          );
                        }
                        if (nextIndex >= 0) {
                          event.preventDefault();
                          nodes[nextIndex]?.focus();
                          if (event.shiftKey) {
                            const from = entries.findIndex(
                              (v) => v.path === anchor.current,
                            );
                            const start = from < 0 ? index : from;
                            if (from < 0) anchor.current = e.path;
                            setSelection(
                              entries
                                .slice(
                                  Math.min(start, nextIndex),
                                  Math.max(start, nextIndex) + 1,
                                )
                                .map((v) => v.path),
                            );
                          }
                        }
                        if (
                          event.key === "ContextMenu" ||
                          (event.shiftKey && event.key === "F10")
                        ) {
                          event.preventDefault();
                          if (!selection.includes(e.path))
                            setSelection([e.path]);
                          const box =
                            event.currentTarget.getBoundingClientRect();
                          setMenu({
                            kind: "item",
                            x: Math.max(
                              8,
                              Math.min(box.left, innerWidth - 260),
                            ),
                            y: Math.max(
                              8,
                              Math.min(box.bottom, innerHeight - 390),
                            ),
                          });
                        }
                        if (event.key === "Enter") {
                          event.preventDefault();
                          open(e);
                        }
                        if (event.key === " ") {
                          event.preventDefault();
                          choose(e, event);
                        }
                        if (
                          (event.ctrlKey || event.metaKey) &&
                          event.key === "a"
                        ) {
                          event.preventDefault();
                          setSelection(entries.map((v) => v.path));
                        }
                      }}
                      onContextMenu={(event) => {
                        event.preventDefault();
                        event.stopPropagation();
                        if (!selection.includes(e.path)) setSelection([e.path]);
                        setMenu({
                          kind: "item",
                          x: Math.max(
                            8,
                            Math.min(event.clientX, window.innerWidth - 260),
                          ),
                          y: Math.max(
                            8,
                            Math.min(event.clientY, window.innerHeight - 390),
                          ),
                        });
                      }}
                    >
                      <span className="file-entry-name">
                        <FileVisual entry={e} tiles={view === "grid"} />
 <GitStatus state={git.data?.git} path={e.path}/>
                        {path === "trash:" && e.original ? (
                          <span className="file-entry-labelled">
                            <span>
                              {e.name}
                              {e.link ? " ↗" : ""}
                            </span>
                            <small>{tr("trash.from", { folder: parentFolder(e.original) })}</small>
                          </span>
                        ) : (
                          <span>
                            {e.name}
                            {e.link ? " ↗" : ""}
                          </span>
                        )}
                      </span>
                      <span className="file-entry-size">
                        {e.directory || e.size < 0 ? "—" : bytes(e.size)}
                      </span>
                      <span className="file-entry-date">
                        {(inTrash && !e.deleted) || (archive && !e.modified)
                          ? "—"
                          : new Date((inTrash ? e.deleted! : e.modified) * 1000).toLocaleString(locale(), {
                              dateStyle: "short",
                              timeStyle: "short",
                            })}
                      </span>
                    </div>
                  ))}
                </div>
                {data.isPending && (
                  <p className="file-empty muted">{tr("loading_b6819e91")}</p>
                )}
                {!data.isPending && !data.error && !entries.length && (
                  <p className="file-empty muted">
                    {path === "trash:"
                      ? tr("trash_is_empty_5deff986")
                      : tr("folder_is_empty_428efbdb", {
                          v0: hidden
                            ? ""
                            : " " +
                              tr("or_contains_only_hidden_files_2ae466f1"),
                        })}
                  </p>
                )}
              </>
            )}
          </div>
          <footer className="file-status">
            <span>
              {selected.length
                ? tr("selected_ccd1c631", {
                    v0: selected.length,
                    v1: selected.every((e) => !e.directory && e.size >= 0)
                      ? " · " + bytes(selected.reduce((n, e) => n + e.size, 0))
                      : "",
                  })
                : path
                  ? data.error
                    ? "—"
                    : data.isPending
                      ? tr("loading_b6819e91", { defaultValue: "…" })
                      : tr("items_cb84f921", { v0: entries.length })
                  : tr("places_ea24302a", {
                      v0: places.length + removable.length,
                    })}
              {selected.length > 1
                ? " " + tr("drag_the_selection_onto_a_folder_4a092343")
                : ""}
            </span>
            {inTrash && selected.length > 0 && (single?.original || selected.some((e) => !e.original)) ? (
              <span className="file-status-origin">
                {single?.original
                  ? tr("trash.originalPath", { path: single.original })
                  : tr("trash.originalUnknown")}
              </span>
            ) : path !== "trash:" && !cloudView && !archive && data.data?.freeBytes != null && (
              <span>
                {tr("free_a2f50530") + " "}
                {bytes(data.data.freeBytes)}
              </span>
            )}
          </footer>
        </div>
      </div>
      {permissionTargets && (
        <FolderPermissions
          path={path}
          targets={permissionTargets}
          onClose={() => setPermissionTargets(null)}
        />
      )}
      {menu && (
        <div
          ref={menuRef}
          role={menu.kind === "drop" ? "menu" : "group"}
          tabIndex={-1}
          className="file-context-menu"
          onClick={(e) => e.stopPropagation()}
          onContextMenu={(e) => e.preventDefault()}
          onKeyDown={(e) => {
            if (!e.currentTarget.contains(e.target as Node)) return;
            if (e.key === "Escape") {
              e.stopPropagation();
              setMenu(null);
            }
            if (["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) {
              e.preventDefault();
              const buttons = Array.from(
                e.currentTarget.querySelectorAll<HTMLElement>(
                  "button:not(:disabled),a[href]",
                ),
              );
              const index = buttons.indexOf(
                document.activeElement as HTMLElement,
              );
              if (e.key === "Home" || e.key === "End") { buttons[e.key === "Home" ? 0 : buttons.length-1]?.focus(); return; }
              buttons[
                (index +
                  (e.key === "ArrowDown" ? 1 : buttons.length - 1) +
                  buttons.length) %
                  buttons.length
              ]?.focus();
            }
          }}
          aria-label={
            menu.kind === "folder"
              ? tr("folder_actions_71835020")
              : tr("selected_file_actions_1562ad83")
          }
          style={{ left: menu.x, top: menu.y }}
        >
          {menu.kind === "drop" ? (
            <DropActions copyOnly={readOnly} onChoose={(kind, conflict) => {
              enqueueFiles(q, kind, menu.items!, menu.destination!, conflict);
              setMenu(null);
              setSelection([]);
            }} />
          ) : menu.kind === "item" ? (
            <>
              {itemActions}
              <Button aria-label={tr("archive.copy")} title={tr("archive.copy")} disabled={!selected.length || selected.some(e => e.link)} onClick={() => remember("copy")}><Icon path={mdiContentCopy} /></Button>
              <Button aria-label={tr("archive.cut")} title={tr("archive.cut")} disabled={readOnly || inTrash || !selected.length || selected.some(e => e.link)} onClick={() => remember("move")}><Icon path={mdiContentCut} /></Button>
              {single?.directory && !single.link && !inTrash && pinAction(single.path)}
              <PermissionsMenuAction
                disabled={
                  !!archive || cloudView || inTrash || !selected.length || selected.some((e) => e.link)
                }
                onClick={() => {
                  setPermissionTargets(selected.map((e) => e.path));
                  setMenu(null);
                }}
              />
            </>
          ) : (
            <>
              {pasteButton}
              {pinAction(path, deviceView || readOnly || inTrash || !path || !!data.error)}
              <OperationButton
                icon={mdiFolderPlusOutline}
                label={tr("create_folder_944b559c")}
                actions={["file.mkdir"]}
                initial={{ parent: path }}
                disabled={deviceView || readOnly || inTrash || !path || !!data.error}
              />
              <Button
                aria-label={tr("upload_files_9906a6ad")}
                disabled={!canUpload}
                onClick={() => {
                  uploadInput.current?.click();
                  setMenu(null);
                }}
              >
                <Icon path={mdiUpload} />
              </Button>
              <Button
                aria-label={tr("refresh_c2f668e5")}
                onClick={() => {
                  void data.refetch(); if(path.startsWith("/")) void git.refetch();
                  void locations.refetch();
                  setMenu(null);
                }}
              >
                <Icon path={mdiRefresh} />
              </Button>
              <hr />
              <Button
                aria-label={tr("select_all_978abfe2")}
                disabled={!entries.length || !path}
                onClick={() => {
                  setSelection(entries.map((e) => e.path));
                  setMenu(null);
                }}
              >
                <Icon path={mdiCheckboxMultipleMarkedOutline} />
              </Button>
              <Button
                aria-label={
                  hidden
                    ? tr("hide_hidden_files_1019f837")
                    : tr("show_hidden_files_d8786d06")
                }
                onClick={() => {
                  setHidden(!hidden);
                  setMenu(null);
                }}
              >
                <Icon path={mdiEyeOffOutline} />
              </Button>
              <hr />
              <Button
                aria-label={tr("list_a21729ad")}
                aria-pressed={view === "list"}
                onClick={() => {
                  setView("list");
                  setMenu(null);
                }}
              >
                <Icon path={mdiFormatListBulleted} />
              </Button>
              <Button
                aria-label={tr("icons_4f97c256")}
                aria-pressed={view === "grid"}
                onClick={() => {
                  setView("grid");
                  setMenu(null);
                }}
              >
                <Icon path={mdiViewGridOutline} />
              </Button>
            </>
          )}
        </div>
      )}
      <Dialog.Root
        open={!!preview}
        onOpenChange={(open) => {
          if (!open) setPreview(null);
        }}
      >
        {preview && <Preview key={preview.path} entry={preview} />}
      </Dialog.Root>
    </>
  );
}
type FolderTreeProps = {
  writableOnly?: boolean;
  onUnpin?: () => void;
  unpinDisabled?: boolean;
  dropAllowed?: boolean;
  prepare?: () => Promise<string>;
  folder: string;
  label: string;
  icon?: string;
  current: string;
  hidden: boolean;
  navigate: (path: string, origin?: HTMLButtonElement) => void;
  dropTarget: string;
  folderDrop: (path: string) => {
    onDragOver: (event: DragEvent) => void;
    onDragLeave: () => void;
    onDrop: (event: DragEvent) => void;
  };
};
function FolderTree({
  writableOnly = false,
  onUnpin,
  unpinDisabled,
  folder: initialFolder,
  dropAllowed = true,
  prepare,
  label,
  icon = mdiFolderOutline,
  current,
  hidden,
  navigate,
  dropTarget,
  folderDrop,
}: FolderTreeProps) {
  const [expanded, setExpanded] = useState(false);
  const [resolved, setResolved] = useState("");
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState("");
  const lock = useRef(false);
  const folder = resolved || initialFolder;
  useEffect(() => {
    if (!dropAllowed) setExpanded(false);
  }, [dropAllowed]);
  async function activate(expand: boolean, origin: HTMLButtonElement) {
    if (lock.current) return;
    if (expand && expanded) {
      setExpanded(false);
      return;
    }
    lock.current = true;
    setBusy(true);
    setFailure("");
    try {
      const destination = prepare ? await prepare() : folder;
      setResolved(destination);
      if (expand) setExpanded(true);
      else navigate(destination, origin);
    } catch (e) {
      setFailure((e as Error).message);
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }
  const listing = useQuery({
    queryKey: ["files", folder],
    queryFn: ({ signal }) => listFolder<Listing>(folder, signal),
    enabled: expanded,
    subscribed: expanded,
    refetchInterval: expanded && !folder.startsWith("arc:") && !folder.startsWith("cloud:") ? 10000 : false,
  });
  const reasonId = useId();
  const archiveDestination = writableOnly && folder.startsWith("arc:");
  const destinationReason = !archiveDestination ? "" :
    rarFolder(folder) || listing.data?.readOnly ? tr("archive.readOnly") :
    !listing.isSuccess ? (expanded ? listing.error?.message || tr("loading_b6819e91") : tr("archive.expandToCheck")) : "";
  const branchExplainsReason = !!destinationReason && expanded && !rarFolder(folder) && !listing.data?.readOnly && !listing.isSuccess;
  const children = (listing.data?.entries ?? [])
    .filter(
      (e) => !!folderTarget(e) && (hidden || !e.name.startsWith(".")),
    )
    .sort((a, b) => a.name.localeCompare(b.name, locale(), { numeric: true }));
  return (
    <li>
      <div
        className={`file-tree-row ${current === folder ? "active" : ""} ${dropTarget === folder ? "file-move-target" : ""}`}
        {...(dropAllowed ? folderDrop(folder) : {})}
      >
        <button
          className="file-tree-toggle"
          aria-label={`${expanded ? tr("collapse_4faa82f5") : tr("expand_fd3ae0ea")} ${label}`}
          aria-expanded={expanded}
          title={expanded ? tr("collapse_4faa82f5") : tr("expand_fd3ae0ea")}
          aria-disabled={busy || undefined}
          onClick={(event) => void activate(true, event.currentTarget)}
        >
          <Icon path={mdiChevronRight} />
        </button>
        <button
          className="file-tree-link"
          title={folder}
          aria-current={current === folder ? "page" : undefined}
          aria-describedby={destinationReason ? reasonId : undefined}
          aria-disabled={busy || undefined}
          disabled={!!destinationReason || (writableOnly && listing.data?.readOnly)}
          onClick={(event) => void activate(false, event.currentTarget)}
        >
          <Icon path={icon} />
          <span>{label}</span>
        </button>
        {onUnpin && <button className="file-pin-remove" title={tr("pins.remove")} aria-label={tr("pins.remove") + ": " + label} disabled={unpinDisabled} onClick={onUnpin}><Icon path={mdiPinOffOutline} /></button>}
      </div>
      {destinationReason && !branchExplainsReason && <p id={reasonId} className="file-tree-message">{destinationReason}</p>}
      {busy && <p className="file-tree-message">{tr("connecting_40b27edf")}</p>}
      {failure && <p className="file-tree-message error-text">{failure}</p>}
      {expanded && (
        <ul className="file-tree-children">
          {listing.isPending ? (
            <li id={branchExplainsReason ? reasonId : undefined} className="file-tree-message">{tr("loading_b6819e91")}</li>
          ) : listing.error ? (
            <li id={branchExplainsReason ? reasonId : undefined} className="file-tree-message error-text">
              {listing.error.message}
              <button
                title={tr("retry_9e506acb")}
                aria-label={tr("retry_loading_folders_0203864a")}
                onClick={() => void listing.refetch()}
              >
                <Icon path={mdiRefresh} />
              </button>
            </li>
          ) : children.length ? (
            children.map((child) => (
              <FolderTree
                key={child.path}
                writableOnly={writableOnly}
                folder={folderTarget(child)!}
                label={child.name}
                current={current}
                hidden={hidden}
                navigate={navigate}
                dropTarget={dropTarget}
                folderDrop={folderDrop}
              />
            ))
          ) : (
            <li className="file-tree-message">
              {tr("no_subfolders_2d70ca1b")}
            </li>
          )}
        </ul>
      )}
    </li>
  );
}
function DeviceTree({
  device,
  devices,
  prepare,
  ...props
}: Omit<FolderTreeProps, "folder" | "label" | "icon" | "prepare"> & {
  device: Removable;
  devices: Removable[];
  prepare: (volume: Removable) => Promise<string>;
}) {
  const [expanded, setExpanded] = useState(false);
  const label = device.model?.trim() || device.media?.name || device.name;
  const single = singleVolume(device, devices);
  const icon = device.media?.kind === "sd" ? mdiMicroSd : mdiUsbFlashDriveOutline;
  const volumeTree = (v: Removable, name: string, volumeIcon: string) => (
    <FolderTree
      key={v.path + v.uuid}
      {...props}
      folder={v.mountpoints?.find(Boolean) || volumeMountParams(v).point}
      label={name}
      icon={volumeIcon}
      dropAllowed={!!v.mountpoints?.some(Boolean)}
      prepare={() => prepare(v)}
    />
  );
  if (single) return volumeTree(single, label, icon);
  const volumes = deviceVolumes(device, devices);
  return (
    <li>
      <div className="file-tree-row">
        <button
          className="file-tree-toggle"
          title={expanded ? tr("collapse_4faa82f5") : tr("expand_fd3ae0ea")}
          aria-label={`${expanded ? tr("collapse_4faa82f5") : tr("expand_fd3ae0ea")} ${label}`}
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
        >
          <Icon path={mdiChevronRight} />
        </button>
        <button
          className="file-tree-link"
          title={device.path}
          aria-current={props.current === "device:" + device.path ? "page" : undefined}
          onClick={(event) => {
            setExpanded(true);
            props.navigate("device:" + device.path, event.currentTarget);
          }}
        >
          <Icon path={icon} />
          <span>{label}</span>
        </button>
      </div>
      {expanded && (
        <ul className="file-tree-children">
          {volumes.map((v) =>
            volumeTree(v, `${v.name} · ${v.fstype}`, mdiHarddisk),
          )}
          {!volumes.length && (
            <li className="file-tree-message">
              {tr("no_accessible_file_systems_df581231")}
            </li>
          )}
        </ul>
      )}
    </li>
  );
}
registerModule({
  id: "files",
  title: tr("files_cdea63f8"),
  path: "/files",
  icon: mdiFolderOutline,
  component: FilesPage,
  widgets: {
    files: {
      title: tr("files_cdea63f8"),
      width: 1,
      height: 1,
      module: tr("files_cdea63f8"),
      href: "/files",
    },
  },
});
function Preview({ entry }: { entry: Entry }) {
  const [loading, setLoading] = useState(true);
  const [text, setText] = useState("");
  const [image, setImage] = useState("");
  const [error, setError] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    let objectURL: string | undefined;
    setLoading(true);
    void (async () => {
      try {
        const ext = entry.name.split(".").at(-1)?.toLowerCase() ?? "";
        const images: Record<string, string> = {
          png: "image/png",
          jpg: "image/jpeg",
          jpeg: "image/jpeg",
          webp: "image/webp",
          gif: "image/gif",
        };
        const mime = images[ext];
        if (
          !mime &&
          ![
            "txt",
            "md",
            "json",
            "log",
            "csv",
            "yaml",
            "yml",
            "ini",
            "conf",
          ].includes(ext)
        )
          throw Error(tr("this_file_type_can_be_downloaded_40d0d6f7"));
        const limit = mime ? 8 * 1024 * 1024 : 1024 * 1024;
        if (entry.size > limit)
          throw Error(tr("the_file_is_too_large_to_preview_d4e2dd3d"));
        const r = await fetch(
          "/api/v1/files/content?target=" + encodeURIComponent(entry.path),
          {
            signal: controller.signal,
          },
        );
        if (!r.ok || !r.body) throw Error(tr("could_not_read_file_6d02ec2f"));
        const reader = r.body.getReader();
        const chunks: Uint8Array<ArrayBuffer>[] = [];
        let size = 0;
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          size += value.length;
          if (size > limit) {
            await reader.cancel();
            throw Error(tr("preview_size_limit_exceeded_e60974d1"));
          }
          chunks.push(value);
        }
        const blob = new Blob(chunks, { type: mime ?? "text/plain" });
        if (mime) {
          if (controller.signal.aborted) return;
          objectURL = URL.createObjectURL(blob);
          setImage(objectURL);
          setLoading(false);
        } else {
          setText(await blob.text());
          setLoading(false);
        }
      } catch (e) {
        if (!controller.signal.aborted) {
          setError((e as Error).message);
          setLoading(false);
        }
      }
    })();
    return () => {
      controller.abort();
      if (objectURL) URL.revokeObjectURL(objectURL);
    };
  }, [entry]);
  return (
    <Dialog.Portal>
      <Dialog.Overlay className="dialog-overlay" />
      <DialogContent
        className="settings-dialog"
        header={
          <>
            {" "}
            <div className="dialog-heading">
              <Dialog.Title>{entry.name}</Dialog.Title>
            </div>
            <Dialog.Description className="muted small">
              {displayPath(entry.path)}
            </Dialog.Description>{" "}
          </>
        }
        variant="details"
        intent="inspect"
        dirty={false}
      >
        {loading ? (
          <p role="status">{tr("loading_b6819e91")}</p>
        ) : error ? (
          <Notice error>{error}</Notice>
        ) : image ? (
          <img src={image} alt={entry.name} style={{ maxWidth: "100%" }} />
        ) : (
          <pre style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
            {text}
          </pre>
        )}
      </DialogContent>
    </Dialog.Portal>
  );
}
