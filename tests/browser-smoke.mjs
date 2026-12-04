const { chromium } = await import(
  process.env.PLAYWRIGHT_MODULE || "playwright"
);
import { createServer } from "node:http";
import { readFile, mkdir } from "node:fs/promises";
import { resolve, extname, sep, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const output =
  process.env.JOURNAL_ARTIFACTS || resolve(root, "work/browser-artifacts");
const server = createServer(async (req, res) => {
  try {
    if (req.url === "/") {
      res.setHeader("Content-Type", "text/html");
      res.end(
        '<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/style.css"><body>',
      );
      return;
    }
    const path = resolve(
      root,
      "." + new URL(req.url, "http://localhost").pathname,
    );
    if (!path.startsWith(root + sep)) throw Error("outside");
    res.setHeader(
      "Content-Type",
      { ".js": "text/javascript", ".css": "text/css" }[extname(path)] ??
        "text/plain",
    );
    res.end(await readFile(path));
  } catch {
    res.statusCode = 404;
    res.end("missing");
  }
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const browser = await chromium.launch({ headless: true, channel: "msedge" });
const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
const errors = [];
page.on("pageerror", (e) => errors.push(e.message));
try {
  await page.goto("http://127.0.0.1:" + server.address().port + "/");
  await page.evaluate(async () => {
    // Exercise the same missing secure-context APIs as a phone LAN origin.
    const getRandomValues = crypto.getRandomValues.bind(crypto);
    Object.defineProperty(window, "crypto", {
      value: { getRandomValues },
      configurable: true,
    });
    const { Journal } = await import("/src/journal.js"),
      { JournalUI } = await import("/src/ui.js");
    const c = {
      chatId: "isolated-test",
      characterId: 0,
      groupId: null,
      characters: [{ name: "测试角色", avatar: "test.png" }],
      chat: [
        {
          mes: "2032年4月1日 <summary>下雨的傍晚，两人留在家中整理旧照片。</summary>",
        },
        {
          mes: "2032年4月2日 <summary>第二天，两人走过旧街道。</summary>",
          is_user: true,
        },
      ],
      chatMetadata: {},
      setExtensionPrompt() {},
      getTokenCountAsync: async (text) => text.length,
      getRequestHeaders: () => ({}),
      getPresetManager: () => ({
        getAllPresets: () => ["测试预设"],
        getSelectedPresetName: () => "测试预设",
        getCompletionPresetByName: () => ({
          prompts: [
            {
              identifier: "sum",
              name: "摘要",
              content: "<summary>忠实摘要</summary>",
            },
            { identifier: "archive", name: "总结", content: "忠实归档剧情" },
          ],
          prompt_order: [
            {
              character_id: 100001,
              order: [
                { identifier: "sum", enabled: true },
                { identifier: "archive", enabled: true },
              ],
            },
          ],
          extensions: {
            baibaiToolkit: {
              presetPromptGroups: {
                groups: [{ id: "g", name: "剧情整理", collapsed: false }],
                prompts: { sum: { groupId: "g" }, archive: { groupId: "g" } },
              },
            },
          },
        }),
      }),
      saveChat: async () => {},
      ConnectionManagerRequestService: { getSupportedProfiles: () => [] },
    };
    const j = new Journal(() => c);
    j.readServer = async () => structuredClone(c.chatMetadata.storyJournal);
    await j.load();
    await j.extractRange();
    window.j = j;
    window.c = c;
    window.ui = new JournalUI(j);
    await ui.open();
  });
  const geometry = async (label) => {
    const value = await page.locator("#sj-journal").evaluate((el) => {
      const r = el.getBoundingClientRect(),
        v = window.visualViewport ?? {
          width: innerWidth,
          height: innerHeight,
          offsetLeft: 0,
          offsetTop: 0,
        };
      return {
        left: r.left,
        top: r.top,
        width: r.width,
        height: r.height,
        vw: v.width,
        vh: v.height,
        x: v.offsetLeft,
        y: v.offsetTop,
        overflow: el.scrollWidth > el.clientWidth + 1,
      };
    });
    assert.ok(
      Math.abs(value.left + value.width / 2 - value.x - value.vw / 2) < 1,
      label + " x centre",
    );
    assert.ok(
      Math.abs(value.top + value.height / 2 - value.y - value.vh / 2) < 1,
      label + " y centre",
    );
    assert.ok(!value.overflow, label + " horizontal overflow");
    console.log(label, JSON.stringify(value));
  };
  await geometry("portrait 390x844");
  await page.addStyleTag({
    content:
      "dialog{left:70%!important;top:0!important;transform:translate(-50%,-50%)!important;margin:0!important}body{transform:translateX(50px)}",
  });
  await page.evaluate(() => ui.viewport.update());
  await geometry("host dialog positioning overrides");
  await page
    .getByRole("button", { name: "编辑记录", exact: true })
    .first()
    .click();
  await page.getByLabel("叙事正文").fill("人工编辑后的往事。");
  await page.evaluate(() => ui.render());
  assert.equal(
    await page.getByLabel("叙事正文").inputValue(),
    "人工编辑后的往事。",
  );
  await page.getByRole("button", { name: "保存", exact: true }).click();
  await page.getByText("人工编辑后的往事。", { exact: true }).waitFor();
  await page.locator(".sj-entry-more > summary").first().click();
  await page
    .getByRole("button", { name: "关联事件", exact: true })
    .first()
    .click();
  await page.getByLabel("事件名称", { exact: true }).fill("重看旧照片");
  await page.getByRole("button", { name: "保存事件", exact: true }).click();
  await page.getByRole("button", { name: "整理", exact: true }).click();
  await page.getByLabel("界面显示多少层摘要", { exact: true }).fill("1");
  await page
    .getByRole("button", { name: "保存摘要方式与显示", exact: true })
    .click();
  assert.equal(await page.evaluate(() => j.db.settings.displayCount), 1);
  assert.equal(await page.evaluate(() => j.db.records.length), 2);
  await page.getByRole("button", { name: "手账", exact: true }).click();
  assert.equal(await page.locator(".sj-entry").count(), 1);
  await page.getByRole("button", { name: "连接与保存", exact: true }).click();
  assert.equal(await page.locator(".sj-preset-row").count(), 2);
  await page
    .getByRole("button", { name: "保存连接与预设", exact: true })
    .click();
  await page.getByRole("button", { name: "重要日期", exact: true }).click();
  await page.getByRole("button", { name: "新增重要日期", exact: true }).click();
  await page.getByLabel("名称", { exact: true }).fill("相识日");
  await page
    .getByLabel("日期（保留实际精度）", { exact: true })
    .fill("2032-04-01");
  await page.getByRole("button", { name: "保存重要日期", exact: true }).click();
  assert.equal(await page.evaluate(() => j.db.anniversaries.length), 1);
  await page.getByRole("button", { name: "手账", exact: true }).click();
  await page.getByRole("button", { name: /2032-04-01，1 条剧情/ }).click();
  assert.equal(await page.locator(".sj-entry").count(), 1);
  await page.getByRole("button", { name: "原文来源", exact: true }).click();
  await page
    .getByText(/下雨的傍晚/)
    .last()
    .waitFor();
  await page.setViewportSize({ width: 360, height: 800 });
  await page.evaluate(() => ui.viewport.update());
  await geometry("portrait 360x800");
  await page.setViewportSize({ width: 844, height: 390 });
  await page.evaluate(() => ui.viewport.update());
  await geometry("landscape 844x390");
  await page.setViewportSize({ width: 390, height: 844 });
  await page.evaluate(() => {
    const viewport = new EventTarget();
    Object.assign(viewport, {
      width: 390,
      height: 330,
      offsetLeft: 0,
      offsetTop: 240,
    });
    Object.defineProperty(window, "visualViewport", {
      value: viewport,
      configurable: true,
    });
    ui.viewport.update();
  });
  await geometry("keyboard visual viewport");
  await page.evaluate(() => {
    Object.assign(visualViewport, {
      width: 320,
      height: 470,
      offsetLeft: 60,
      offsetTop: 90,
    });
    visualViewport.dispatchEvent(new Event("resize"));
    ui.viewport.update();
  });
  await geometry("zoom offset viewport");
  await page.evaluate(() => {
    delete window.visualViewport;
    ui.viewport.update();
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.evaluate(() => ui.viewport.update());
  await page.evaluate(() => {
    for (const [k, v] of Object.entries({
      "--SmartThemeBlurTintColor": "rgb(242,242,239)",
      "--SmartThemeBodyColor": "rgb(40,44,40)",
      "--SmartThemeQuoteColor": "rgb(72,90,72)",
      "--SmartThemeBorderColor": "rgb(200,205,200)",
    }))
      document.documentElement.style.setProperty(k, v);
    ui.calendarDay = "";
    ui.calendarFilter = "";
    ui.calendarCollapsed = false;
    ui.render();
    document.querySelector("#sj-journal main").scrollTop = 0;
  });
  await mkdir(output, { recursive: true });
  await page.screenshot({ path: resolve(output, "journal-portrait.png") });
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.evaluate(() => ui.viewport.update());
  await geometry("desktop 1280x900");
  await page.screenshot({ path: resolve(output, "journal-desktop.png") });
  // Theme variables must update immediately without recreating the dialog.
  for (const [name, bg, fg] of [
    ["dark", "rgb(20, 20, 24)", "rgb(235, 235, 240)"],
    ["light", "rgb(248, 248, 245)", "rgb(30, 30, 35)"],
    ["custom", "rgb(35, 25, 58)", "rgb(240, 231, 255)"],
  ]) {
    await page.evaluate(
      ([bg, fg]) => {
        document.documentElement.style.setProperty(
          "--SmartThemeBlurTintColor",
          bg,
        );
        document.documentElement.style.setProperty("--SmartThemeBodyColor", fg);
        document.documentElement.style.setProperty(
          "--SmartThemeQuoteColor",
          fg,
        );
        document.documentElement.style.setProperty(
          "--SmartThemeBorderColor",
          fg,
        );
      },
      [bg, fg],
    );
    const colors = await page
      .locator("#sj-journal")
      .evaluate((el) => ({
        background: getComputedStyle(el).backgroundColor,
        color: getComputedStyle(el).color,
      }));
    assert.equal(colors.background, bg, name + " background");
    assert.equal(colors.color, fg, name + " text");
  }
  assert.deepEqual(errors, []);
  console.log(
    "PASS: UI editing, event, settings, anniversary, day navigation, source reading, viewport matrix, no page errors",
  );
} finally {
  await browser.close();
  await new Promise((r) => server.close(r));
}
