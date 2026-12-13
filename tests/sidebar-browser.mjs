import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const { chromium, expect } = createRequire(
  new URL("../../../frontend/package.json", import.meta.url),
)("@playwright/test");
const base = process.env.NAS_ORIGIN ?? "http://127.0.0.1:15178";
const browser = await chromium.launch({
  executablePath: process.env.CHROME_PATH ?? "/opt/google/chrome/chrome",
  args: ["--no-sandbox"],
});
const places = [
  { kind: "home", name: "Home", path: "/home/test" },
  { kind: "device", path: "/disk", name: "Disk" },
];
const devices = [
  { type: "disk", ejectable: true, name: "USB", path: "/dev/test", size: 4096 },
  ...[1, 2].map((n) => ({
    type: "part",
    parent: "/dev/test",
    path: "/dev/test" + n,
    name: "USB" + n,
    mountpoints: ["/usb" + n],
    uuid: "fixture" + n,
    fstype: "ext4",
    size: 2048,
  })),
];
const folders = {
  "/home/test": ["Alpha", "Beta"],
  "/home/test/Alpha": ["Child"],
};

async function check(language, theme, width) {
  const page = await browser.newPage({ viewport: { width, height: 900 } });
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  const installed = [
    {
      id: "files",
      enabled: true,
      title: "Files",
      version: "test",
      files: { "ui/index.js": "test", "ui/index.css": "test" },
    },
  ];
  await page.routeWebSocket("**/api/v1/**", () => {});
  await page.addInitScript(
    ({ language, theme }) => {
      localStorage.setItem("panasms-guest-language", language);
      localStorage.setItem("panasms-guest-theme", theme);
    },
    { language, theme },
  );
  let releaseVolume;
  const volumeReady = new Promise((resolve) => {
    releaseVolume = resolve;
  });
  let allowVolume = false;
  let mountedJob;
  await page.route("**/api/v1/**", async (route) => {
    const url = new URL(route.request().url());
    const asset = url.pathname.match(
      /^\/api\/v1\/module-assets\/files\/(index\.(js|css))$/,
    );
    if (asset)
      return route.fulfill({
        path: fileURLToPath(new URL("../dist/ui/" + asset[1], import.meta.url)),
      });
    const key = url.searchParams.get("view") ?? url.pathname.split("/").pop();
    if (allowVolume && key === "plan") {
      await volumeReady;
      return route.fulfill({
        json: { fingerprint: "test", confirmation: "USB1" },
      });
    }
    if (allowVolume && key === "run") {
      const { id, action, params } = route.request().postDataJSON();
      assert.equal(action, "mount.open");
      assert.equal(params.point, "/usb1");
      mountedJob = {
        id,
        action,
        status: "succeeded",
        result: { point: params.point },
      };
      return route.fulfill({ json: { id } });
    }
    const path = url.searchParams.get("target") ?? "";
    const entries = (folders[path] ?? []).map((name) => ({
      name,
      path: path + "/" + name,
      directory: true,
      link: false,
      size: 0,
      modified: 1,
    }));
    const values = {
      session: { username: "test", role: "admin" },
      preferences: {
        language,
        theme,
        filePins: ["/pin"],
        taskbar: [],
        taskbarMobile: [],
      },
      profile: { groups: [], keys: [] },
      modules: { installed },
      notifications: [],
      connections: [],
      grants: [],
      jobs: mountedJob ? [mountedJob] : [],
      storage: { devices: [], mounts: [], arrays: [] },
      avatar: {},
      wallpaper: {},
      "storage-options": { devices },
      files: { roots: places.map((p) => p.path), places, path, entries },
    };
    return Object.hasOwn(values, key)
      ? route.fulfill({ json: values[key] })
      : route.fulfill({ status: 503, json: { error: "Unavailable" } });
  });
  await page.goto(base + "/files");
  const sidebar = page.locator(".file-sidebar");
  const toggle = page.locator(".file-places-switch");
  const phone = width < 640;
  if (phone) await toggle.press("Enter");
  const link = (name) => sidebar.getByRole("button", { name, exact: true });
  const home = sidebar.locator(".file-tree-link").first();
  const alpha = link("Alpha");
  const child = link("Child");
  const beta = link("Beta");
  const device = link("USB");
  const press = (key) => page.keyboard.press(key);
  await expect(home).toBeVisible();
  await home.focus();
  await press("ArrowRight");
  await expect(alpha).toBeVisible();
  await expect(home).toBeFocused();
  await press("ArrowRight");
  await expect(alpha).toBeFocused();
  await press("ArrowRight");
  await expect(child).toBeVisible();
  await press("ArrowDown");
  await expect(child).toBeFocused();
  await press("ArrowLeft");
  await expect(alpha).toBeFocused();
  await press("ArrowLeft");
  await expect(child).toHaveCount(0);
  await press("ArrowDown");
  await expect(beta).toBeFocused();
  await press("ArrowDown");
  await expect(link("pin")).toBeFocused();
  await press("ArrowDown");
  await expect(device).toBeFocused();
  await press("ArrowRight");
  await expect(link("USB1 · ext4")).toBeVisible();
  await press("ArrowRight");
  await expect(link("USB1 · ext4")).toBeFocused();
  await press("ArrowRight");
  await expect(sidebar.locator(".file-tree-message.error-text")).toBeVisible();
  await expect(link("USB1 · ext4")).toBeFocused();
  await press("ArrowLeft");
  await expect(device).toBeFocused();
  await press("ArrowLeft");
  await expect(link("USB1 · ext4")).toHaveCount(0);
  await press("End");
  await expect(link("Disk")).toBeFocused();
  await press("Home");
  await expect(home).toBeFocused();
  await press("ArrowDown");
  await press("ArrowDown");
  await press("ArrowUp");
  await expect(alpha).toBeFocused();
  assert.equal(new URL(page.url()).searchParams.get("path"), null);
  const opened = [];
  page.on("framenavigated", (f) => {
    if (f === page.mainFrame())
      opened.push(new URL(f.url()).searchParams.get("path"));
  });
  await press("Enter");
  if (phone) {
    await expect(toggle).toBeFocused();
    await toggle.press("Enter");
  }
  await expect(alpha).toBeFocused();
  await press("ArrowDown");
  await expect(beta).toBeFocused();
  await expect(alpha).toHaveAttribute("aria-current", "page");
  await press("Space");
  if (!phone) await expect(beta).toHaveAttribute("aria-current", "page");
  await expect(phone ? toggle : beta).toBeFocused();
  await expect.poll(() => opened.length).toBe(2);
  assert.deepEqual(opened, ["/home/test/Alpha", "/home/test/Beta"]);
  if (phone) {
    await toggle.press("Enter");
    await device.press("ArrowRight");
    allowVolume = true;
    const first = link("USB1 · ext4");
    await first.press("Enter");
    await expect(first).toHaveAttribute("aria-disabled", "true");
    await press("ArrowDown");
    await expect(link("USB2 · ext4")).toBeFocused();
    releaseVolume();
    await expect(toggle).toBeFocused();
    await toggle.press("Enter");
    await expect(first).toBeFocused();
    await expect(first).toHaveAttribute("aria-current", "page");
  }
  assert.deepEqual(errors, []);
  await page.close();
  console.log("PASS", language, theme, width);
}
try {
  for (const language of ["en", "ru", "uk"])
    for (const theme of ["light", "dark", "light-glass", "dark-glass"])
      for (const width of [1440, 390]) await check(language, theme, width);
} finally {
  await browser.close();
}
