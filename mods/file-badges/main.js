// File badges: watch for files you name (a label and a path relative to a
// checkout) across every checkout of the repos open in Herdr, and say which
// copy a running Docker container is reading. Rules are typed into the panel
// and stored in Herdr's shared state, never in this repository.
import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import { exec, spaces, panes, run, theme, settings, shared, setShared, props, home, window, checking } from "herdr";

export const RULES = "file-badges.rules";
export const FOUND = "file-badges.found";
const WEBSITE_COMMAND = "file-badges.website-command";
export const NONCE = "file-badges.rescan";
export const COLOR = "#ffab40";

const SCAN_MS = 10000, ROOTS_MS = 60000;
const WEBSITE_PORT = "file-badges.website-port";
const DEFAULT_WEBSITE_PORT = "3000";

// Every checkout of the repo at `folder`: jj workspaces, else git worktrees.
async function checkouts(folder) {
  try {
    const jj = await exec("jj", ["--ignore-working-copy", "workspace", "list", "-T", 'self.root() ++ "\\n"'], { cwd: folder });
    if (jj.code === 0) return jj.stdout.split("\n").map(s => s.trim()).filter(Boolean);
  } catch { /* Not jj, or jj missing. */ }
  try {
    const git = await exec("git", ["worktree", "list", "--porcelain"], { cwd: folder });
    if (git.code === 0) return git.stdout.split("\n").filter(l => l.startsWith("worktree ")).map(l => l.slice(9).trim());
  } catch { /* Not a repo. */ }
  return [];
}

// Running containers and the host folders they mount.
async function containers(websitePort) {
  const ps = await exec("docker", ["ps", "-q"], { timeout: 10000 });
  if (ps.code !== 0) throw new Error(ps.stderr.trim() || "docker ps failed");
  const ids = ps.stdout.split("\n").map(s => s.trim()).filter(Boolean);
  if (!ids.length) return [];
  const format = '{{json .Name}}\t{{json .Mounts}}\t{{json (index .Config.Labels "com.docker.compose.project.working_dir")}}\t{{json .NetworkSettings.Ports}}';
  const r = await exec("docker", ["inspect", "-f", format, ...ids], { timeout: 10000 });
  if (r.code !== 0) throw new Error(r.stderr.trim() || "docker inspect failed");
  return r.stdout.trim().split("\n").map(line => {
    const [name, mounts, workingDir, ports] = line.split("\t").map(field => JSON.parse(field));
    return {
      name: name.replace(/^\//, ""),
      mounts: mounts.map(m => m.Source?.replace(/\/+$/, "")).filter(Boolean),
      workingDir,
      publishesWebsite: Object.entries(ports ?? {}).some(([port, bindings]) =>
        port.endsWith("/tcp") && bindings?.some(b =>
          b.HostPort === websitePort && ["", "0.0.0.0", "::", "127.0.0.1", "::1"].includes(b.HostIp))),
    };
  });
}

function checkoutFor(path, roots) {
  return roots.filter(root => path === root || path?.startsWith(root + "/"))
    .sort((a, b) => b.length - a.length)[0];
}

async function localWebsite(roots, websitePort) {
  const listener = await exec("/usr/sbin/lsof", ["-nP", "-a", `-iTCP:${websitePort}`, "-sTCP:LISTEN", "-Fp"], { timeout: 5000 });
  // lsof exits 1 when it finds nothing.
  if (listener.code === 1 && !listener.stdout && !listener.stderr) return [];
  if (listener.code !== 0) throw new Error("Could not inspect the local listener.");
  const pids = listener.stdout.split("\n").filter(line => /^p\d+$/.test(line)).map(line => line.slice(1));
  if (!pids.length) return [];
  const cwd = await exec("/usr/sbin/lsof", ["-a", "-p", pids.join(","), "-d", "cwd", "-Fn"], { timeout: 5000 });
  const paths = cwd.stdout.split("\n").filter(line => line.startsWith("n/"));
  return paths.length ? paths.map(line => checkoutFor(line.slice(1), roots) ?? null) : [null];
}

const tilde = p => { const h = home().replace(/\/$/, ""); return p === h ? "~" : p.startsWith(h + "/") ? "~" + p.slice(h.length) : p; };

export default class FileBadges extends View {
  init(_props, cx) {
    this.label = InputState.new({ placeholder: "Label, e.g. staging" });
    this.path = InputState.new({ placeholder: "Path inside the checkout" });
    this.setup = InputState.new({ placeholder: "Turn on command (optional), run in a new tab in the checkout" });
    this.websiteCommand = InputState.new({ placeholder: "Dev command, e.g. npm run dev" });
    this.websiteCommand.set_value(shared(WEBSITE_COMMAND) ?? "");
    this.websitePort = InputState.new({ placeholder: DEFAULT_WEBSITE_PORT });
    this.websitePort.set_value(shared(WEBSITE_PORT) ?? DEFAULT_WEBSITE_PORT);
    this.websiteCommandFeedback = null;
    this.editing = null;
    this.confirm = null; this.error = null; this.dockerError = null; this.scanning = false;
    this.roots = []; this.rootsAt = 0;
    // Only the status-bar copy scans: it is always shown, and a panel in a
    // hidden stack doesn't run. Other copies ask it to rescan through NONCE.
    this.scanner = Boolean(props()?.status);
    if (!this.scanner || checking()) return;
    this.nonce = shared(NONCE);
    this.scan(cx);
    cx.timer.every(SCAN_MS, cx => { if (window()?.visible !== false) this.scan(cx); });
  }

  // Ask the scanner for a fresh scan, with checkouts looked up again.
  rescan(cx) {
    if (this.scanner) this.scan(cx, true);
    else setShared(NONCE, Date.now());
  }

  rules() {
    const r = shared(RULES);
    return Array.isArray(r) ? r.filter(x => x && typeof x.label === "string" && typeof x.path === "string") : [];
  }

  // Local folders Herdr shows: space folders and terminal folders.
  folders() {
    const local = spaces().filter(s => !s.machine);
    const tabs = new Set(local.flatMap(s => s.tabs.map(t => t.id)));
    return [...new Set([...local.map(s => s.folder), ...panes().filter(p => tabs.has(p.tab)).map(p => p.cwd)].filter(Boolean))];
  }

  scan(cx, force = false) {
    // A scan asked for mid-scan runs right after it (forced if any ask was).
    if (this.scanning && Date.now() - this.scanningAt < 60000) { this.again = { force: force || Boolean(this.again?.force) }; return; }
    this.scanning = true; this.scanningAt = Date.now();
    cx.spawn(async cx => {
      try {
        const rules = this.rules();
        if (force || Date.now() - this.rootsAt > ROOTS_MS) {
          const folders = this.folders();
          const lists = await Promise.all(folders.map(checkouts));
          this.roots = [...new Set(lists.flat())].sort();
          this.rootsAt = Date.now();
        }
        const candidates = rules.flatMap(rule => this.roots.map(root => {
          const file = `${root}/${rule.path.replace(/^\/+/, "")}`;
          return { label: rule.label, rel: rule.path, root, file, dir: file.slice(0, file.lastIndexOf("/")) };
        }));
        let present = new Set();
        if (candidates.length) {
          // One process for every path; ls prints those that exist. The file's
          // folder tells which checkouts the rule applies to at all.
          const r = await exec("/bin/ls", ["-d", "--", ...new Set(candidates.flatMap(c => [c.file, c.dir]))]);
          present = new Set(r.stdout.split("\n").map(s => s.trim()).filter(Boolean));
        }
        const found = candidates.filter(c => present.has(c.file));
        const missing = candidates.filter(c => !present.has(c.file) && present.has(c.dir))
          .map(c => ({ label: c.label, path: c.rel, root: c.root, file: c.file }));
        const websitePort = shared(WEBSITE_PORT) ?? DEFAULT_WEBSITE_PORT;
        let running = [];
        this.dockerError = null;
        try { running = await containers(websitePort); }
        catch (e) { this.dockerError = String(e.message ?? e).split("\n")[0]; }
        let website = [];
        let websiteError = null;
        try {
          const published = running.filter(container => container.publishesWebsite);
          if (published.length) {
            website = published.map(container => {
              const mounted = [...new Set(container.mounts.map(path => checkoutFor(path, this.roots)).filter(Boolean))];
              return checkoutFor(container.workingDir, this.roots) ?? (mounted.length === 1 ? mounted[0] : null);
            });
          } else {
            website = await localWebsite(this.roots, websitePort);
          }
        } catch (e) { websiteError = String(e.message ?? e); }
        website = [...new Set(website)].sort();
        // A container reads the file when it mounts a folder holding it. Mounts of a
        // whole checkout are left out: that's the code, not the config being served.
        const result = found.map(c => {
          const by = running.find(k => k.mounts.some(m => m !== c.root && c.file.startsWith(m + "/")));
          return { label: c.label, path: c.rel, root: c.root, file: c.file, live: Boolean(by), container: by?.name ?? null };
        });
        const value = { found: result, missing, website, websitePort, websiteError, docker: this.dockerError, at: Date.now() };
        const prev = shared(FOUND);
        if (JSON.stringify({ ...prev, at: 0 }) !== JSON.stringify({ ...value, at: 0 })) setShared(FOUND, value);
        this.error = null;
      } catch (e) { this.error = String(e.message ?? e); }
      finally {
        this.scanning = false; cx.notify();
        if (this.again) { const { force } = this.again; this.again = null; this.scan(cx, force); }
      }
    });
  }

  saveRule(cx) {
    const label = this.label.value().trim(), path = this.path.value().trim().replace(/^\.\//, "");
    const setup = this.setup.value().trim();
    if (!label || !path) { this.error = "Enter a label and a path."; cx.notify(); return; }
    if (path.startsWith("/") || path.split("/").includes("..")) { this.error = "Use a path inside the checkout, such as dir/file.yml."; cx.notify(); return; }
    const rule = { label, path, ...(setup ? { setup } : {}) };
    const rules = this.rules().filter((r, i) => i !== this.editing && !(r.label === label && r.path === path));
    rules.splice(this.editing ?? rules.length, 0, rule);
    setShared(RULES, rules);
    this.clearForm(); this.error = null;
    this.rescan(cx);
  }

  editRule(i, cx) {
    const r = this.rules()[i];
    this.editing = i;
    this.label.set_value(r.label); this.path.set_value(r.path);
    this.setup.set_value(r.setup ?? "");
    cx.notify();
  }

  clearForm() {
    this.editing = null;
    for (const input of [this.label, this.path, this.setup]) input.set_value("");
  }

  // The person's login shell, so their shell functions work in commands. On macOS
  // the account's shell (dscl) wins: $SHELL can be another shell that launched Herdr.
  async shell() {
    if (!this.loginShell) {
      const ask = `s=$(dscl . -read "$HOME" UserShell 2>/dev/null | sed -n 's/^UserShell: //p'); printf %s "\${s:-$SHELL}"`;
      try { this.loginShell = (await exec("/bin/sh", ["-c", ask])).stdout.trim(); } catch { /* Fall back below. */ }
      this.loginShell ||= "/bin/sh";
    }
    return this.loginShell;
  }

  // Opens a tab in that checkout running the rule's setup command in the login
  // shell, interactively: it can prompt (a hidden paste stays in the terminal,
  // never in Herdr), and the shell stays open after it ends.
  setUp(entry, command, cx) {
    cx.spawn(async cx => {
      const sh = await this.shell();
      run("tab.new", { name: `${entry.label} · ${entry.root.split("/").pop()}`, folder: entry.root, argv: [sh, "-i", "-c", command] });
      cx.notify();
    });
  }

  devTabName(root) {
    return `Dev · ${tilde(root)}`;
  }

  startDev(root, command, cx) {
    if (this.startingDev) return;
    this.startingDev = true;
    cx.spawn(async cx => {
      try {
        const sh = await this.shell();
        run("tab.new", { name: this.devTabName(root), folder: root, argv: [sh, "-i", "-c", command] });
      } finally {
        this.startingDev = false;
        cx.notify();
      }
    });
  }

  removeRule(i, cx) {
    const rules = this.rules(); rules.splice(i, 1);
    setShared(RULES, rules);
    if (this.editing === i) this.clearForm();
    this.rescan(cx);
  }

  websiteLabel(roots) {
    return roots.map(root => root?.split("/").pop() ?? "Unknown checkout").join(", ");
  }

  // The status-bar segment: one pill per label, amber when a container reads
  // one of its files. Clicking opens the panel.
  renderStatus(cx) {
    if (!checking() && this.nonce !== shared(NONCE)) { this.nonce = shared(NONCE); this.scan(cx, true); }
    const t = theme();
    const state = shared(FOUND);
    const found = state?.found ?? [];
    const website = state?.website ?? [];
    const labels = [...new Set(found.map(f => f.label))].map(label => {
      const files = found.filter(f => f.label === label), live = files.find(f => f.live);
      const name = f => f.root.split("/").pop();
      return { label, live, text: live ? `${label} · ${name(live)}` : files.length > 1 ? `${label} ×${files.length}` : `${label} · ${name(files[0])}` };
    });
    const open = () => { run("layout.select", { stack: "panel-body", child: "file-badges" }); run("layout.show", { id: "panel" }); };
    // The block is as wide as what it shows: the content keeps its natural width
    // and resizes its layout block to match, so nothing leaves a gap beside it.
    const content = h_flex().id("file-badges-content").flex_none().h_full().pl(2).pr(14).gap(6).items_center()
      .on_size_change((size, cx) => this.fit(size.width, cx))
      .when(website.length > 0, el => el.child(div().flex_none().px(6).rounded(4).font_semibold()
        .bg(t.raised).text_color(t.foreground).child(`${state?.websitePort ?? DEFAULT_WEBSITE_PORT} · ${this.websiteLabel(website)}`)))
      .when(!found.length && !website.length, el => el.child(svg("mods/workspace-chrome/layers.svg").size(13).text_color(t.dim)))
      .children(labels.map(l => div().flex_none().px(6).rounded(4).font_semibold()
        .bg(l.live ? COLOR : t.raised).text_color(l.live ? "#1a1a1a" : t.muted).child(l.text)));
    return h_flex().id("file-badges-status").size_full().overflow_hidden().justify_end()
      .bg(t.chrome).border_t(1).border_color(t.border).text_size(11.8).on_click(open)
      .tooltip([
        ...website.map(root => `localhost:${state?.websitePort ?? DEFAULT_WEBSITE_PORT} · ${root ? tilde(root) : "Unknown checkout"}`),
        ...found.map(f => `${f.label}: ${tilde(f.root)}${f.live ? ` (in use by ${f.container})` : ""}`),
      ].join("\n") || "File badges")
      .child(content);
  }

  // on_size_change reports window px; layout sizes are before zoom.
  fit(width, _cx) {
    const px = Math.ceil(width / (Number(settings().zoom) || 1));
    if (checking() || Math.abs(px - (this.width ?? 0)) < 1) return;
    this.width = px;
    run("layout.resize", { id: props()?.block ?? "status-badges", px });
  }

  removeFile(entry, cx) {
    this.confirm = null;
    cx.spawn(async cx => {
      try {
        const r = await exec("/bin/rm", ["-f", "--", entry.file]);
        if (r.code !== 0) this.error = r.stderr.trim() || `Could not remove ${entry.file}`;
      } catch (e) { this.error = String(e.message ?? e); }
      this.rescan(cx);
    });
  }

  render(cx) {
    if (this.scanner) return this.renderStatus(cx);
    const t = theme();
    const rules = this.rules();
    const state = shared(FOUND) ?? { found: [] };
    const found = state.found ?? [];
    const missing = state.missing ?? [];
    const website = state.website ?? [];
    const endpoint = `localhost:${state?.websitePort ?? DEFAULT_WEBSITE_PORT}`;
    const websiteOnly = website.filter(root => root && ![...found, ...missing].some(e => e.root === root));
    const text = (s, c = t.muted, size = 12) => div().text_size(size).text_color(c).child(s);
    // Three kinds of thing, each with its own look so none passes for another:
    // - Pill: what the rule is called, on the left, never clickable. Its fill is the
    //   file's state: amber in use, grey present, outline missing.
    // - Status: plain text with a dot, under the checkout name, never among buttons.
    // - Button: always boxed and on the right. Outlined by default; the one next
    //   step is filled with the accent; confirming a delete is red.
    const button = (id, label, fn, kind = "secondary") => {
      const el = div().id(id).flex_none().px(8).py(3).rounded(6).border_1().text_size(12).cursor_pointer().on_click((_e, cx) => fn(cx)).child(label);
      if (kind === "primary") return el.bg(t.accent).border_color(t.accent).text_color(t.accent_foreground).hover(s => s.opacity(0.85));
      if (kind === "danger") return el.border_color(t.blocked).text_color(t.blocked).hover(s => s.bg(t.hover));
      return el.border_color(t.border).text_color(t.foreground).hover(s => s.bg(t.hover));
    };
    const websiteCommand = shared(WEBSITE_COMMAND);
    const localTabs = spaces().filter(s => !s.machine).flatMap(s => s.tabs);
    const devButton = e => {
      const tab = localTabs.find(tab => tab.name === this.devTabName(e.root));
      if (tab) return button(`dev-stop-${e.file}`, "Stop Dev", () => run("tab.close", { id: tab.id }));
      if (websiteCommand) return button(`dev-start-${e.file}`, "Dev", cx => this.startDev(e.root, websiteCommand, cx));
      return div();
    };
    const pill = (label, state) => {
      const el = div().flex_none().px(6).py(1).rounded(4).border_1().text_size(11).font_semibold().child(label);
      if (state === "live") return el.bg(COLOR).border_color(COLOR).text_color("#1a1a1a");
      if (state === "missing") return el.border_color(t.border).text_color(t.dim);
      return el.bg(t.raised).border_color(t.raised).text_color(t.muted);
    };
    const status = (label, dot) => h_flex().gap(5).items_center().min_w(0)
      .child(div().flex_none().size(7).rounded(4).when(dot === "live", s => s.bg(COLOR)).when(dot === "idle", s => s.bg(t.dim)).when(dot === "none", s => s.border_1().border_color(t.dim)))
      .child(div().text_size(11).truncate().text_color(dot === "live" ? t.foreground : t.dim).child(label));
    // Name on top, status under it; the full path is on the name's tooltip.
    const where = (e, s) => v_flex().flex_1().min_w(0).gap(2)
      .child(div().id(`name-${e.file}`).text_size(12).truncate().text_color(t.foreground).tooltip(tilde(e.file)).child(e.root.split("/").pop()))
      .child(s)
      .when(website.includes(e.root), el => el.child(text(endpoint, t.foreground, 11)));

    const row = (e) => {
      const key = e.file;
      const rule = rules.find(r => r.label === e.label && r.path === e.path);
      const setup = rule?.setup;
      // The file only matters once something reads it, so say how to get there.
      const state = e.live ? status(`In use · ${e.container}`, "live") : status("Not in use", "idle");
      // Turn on is the next step anywhere the copy isn't in use, so it is primary there.
      // On the copy in use, running it again is a restart, e.g. with a new session.
      const actions = h_flex().flex_none().gap(4).items_center()
        .child(devButton(e))
        .when(Boolean(setup), el => el.child(div().id(`resetup-${key}`).tooltip(setup)
          .child(button(`resetup-btn-${key}`, e.live ? `Restart ${e.label}` : `Enable ${e.label}`, cx => this.setUp(e, setup, cx), e.live ? "secondary" : "primary"))))
        // Deleting the file a container reads turns it off there; elsewhere it clears a leftover copy.
        .child(div().id(`rm-tip-${key}`).tooltip(e.live ? `Delete the file ${e.container} reads` : "Delete this copy of the file")
          .child(button(`rm-${key}`, e.live ? `Disable ${e.label}` : "Remove", cx => { this.confirm = key; cx.notify(); })));
      return h_flex().id(`found-${key}`).px(8).py(6).gap(8).items_center().rounded(6).hover(s => s.bg(t.hover))
        .child(pill(e.label, e.live ? "live" : "present"))
        .child(where(e, state))
        .child(this.confirm === key
          ? h_flex().flex_none().gap(4).items_center()
            .when(e.live, el => el.child(text(`${e.container} reads it`, t.dim, 11)))
            .child(button(`rm-yes-${key}`, "Delete file", cx => this.removeFile(e, cx), "danger"))
            .child(button(`rm-no-${key}`, "Keep", cx => { this.confirm = null; cx.notify(); }))
          : actions);
    };

    // A checkout the rule applies to (its folder exists) without the file yet.
    const missingRow = (e) => {
      const key = e.file;
      const setup = rules.find(r => r.label === e.label && r.path === e.path)?.setup;
      return h_flex().id(`missing-${key}`).px(8).py(6).gap(8).items_center().rounded(6).hover(s => s.bg(t.hover))
        .child(pill(e.label, "missing"))
        .child(where(e, status("Not set up", "none")))
        .child(h_flex().flex_none().gap(4).items_center()
          .child(devButton(e))
          .when(Boolean(setup), el => el.child(div().id(`setup-${key}`).tooltip(setup)
            .child(button(`setup-btn-${key}`, `Enable ${e.label}`, cx => this.setUp(e, setup, cx), "primary")))));
    };
    return v_flex().size_full().min_h(0).rounded(10).overflow_hidden().bg(t.background).border_1().border_color(t.border).text_color(t.foreground)
      .child(h_flex().h(38).px(12).flex_none().items_center().justify_between().border_b(1).border_color(t.border)
        .child(div().font_semibold().text_size(13).child("File badges"))
        .child(button("refresh", "Refresh", cx => this.rescan(cx))))
      .child(v_flex().id("fb-body").flex_1().min_h(0).overflow_y_scrollbar().p(8).gap(10)
        .when(Boolean(this.error), el => el.child(text(this.error, t.blocked)))
        .child(v_flex().gap(2)
          .child(div().px(4).pb(2).text_size(11).font_medium().text_color(t.dim).child("CHECKOUTS"))
          .when(!rules.length, el => el.child(div().px(4).child(text("Add a rule below to start looking."))))
          .when(rules.length > 0 && !found.length && !missing.length && !websiteOnly.length, el => el.child(div().px(4).child(text("No open repo has these folders."))))
          .children(found.map(row))
          .children(missing.map(missingRow))
          .children(websiteOnly.map(root => h_flex().px(8).py(6).gap(8).items_center()
            .child(where({ root, file: root }, text("Serving website", t.muted, 11)))
            .child(devButton({ root, file: root }))))
          .when(website.includes(null), el => el.child(div().px(4).child(text(`${endpoint} · Unknown checkout`))))
          .when(Boolean(state.websiteError), el => el.child(div().px(4).child(text(`${endpoint} · ${state.websiteError}`))))
          .when(Boolean(state.docker), el => el.child(div().px(4).pt(4).child(text(`Can't tell which copy is in use: ${state.docker}`, t.dim, 11)))))
        .child(v_flex().px(4).gap(4)
          .child(h_flex().gap(6).items_end()
            .child(v_flex().flex_1().min_w(0).gap(4)
              .child(text("Dev command"))
              .child(div().h(30).px(6).rounded(6).border_1().border_color(t.input)
                .child(Input.new(this.websiteCommand).h_full().text_size(12))))
            .child(v_flex().w(64).gap(4)
              .child(text("Port"))
              .child(div().h(30).px(6).rounded(6).border_1().border_color(t.input)
                .child(Input.new(this.websitePort).h_full().text_size(12))))
            .child(button("save-website-command", "Save", cx => {
              const command = this.websiteCommand.value().trim();
              const input = this.websitePort.value().trim() || DEFAULT_WEBSITE_PORT;
              if (!/^\d+$/.test(input) || Number(input) < 1 || Number(input) > 65535) {
                this.websiteCommandFeedback = "Enter a port from 1 to 65535.";
                cx.notify();
                return;
              }
              const port = String(Number(input));
              setShared(WEBSITE_COMMAND, command);
              setShared(WEBSITE_PORT, port);
              this.websitePort.set_value(port);
              this.websiteCommand.set_value(command);
              this.websiteCommandFeedback = command ? "Website settings saved." : "Port saved. Dev command cleared.";
              this.rescan(cx);
              cx.notify();
            })))
          .when(Boolean(this.websiteCommandFeedback),
            el => el.child(text(this.websiteCommandFeedback, t.muted, 11))))
        .child(v_flex().gap(4)
          .child(div().px(4).pb(2).text_size(11).font_medium().text_color(t.dim).child("RULES"))
          .children(rules.map((r, i) => h_flex().id(`rule-${i}`).px(4).gap(8).items_center()
            .child(pill(r.label, "present"))
            .child(v_flex().flex_1().min_w(0)
              .child(div().truncate().text_size(12).text_color(this.editing === i ? t.accent : t.foreground).tooltip(r.path).child(r.path))
              .when(Boolean(r.setup), el => el.child(div().truncate().text_size(11).text_color(t.dim).tooltip(r.setup).child(`Turn on: ${r.setup}`))))
            .child(button(`rule-edit-${i}`, "Edit", cx => this.editRule(i, cx)))
            .child(button(`rule-del-${i}`, "Delete", cx => this.removeRule(i, cx)))))
          .child(v_flex().px(4).pt(4).gap(6)
            .child(div().h(30).px(6).rounded(6).border_1().border_color(t.input).child(Input.new(this.label).h_full().text_size(12)))
            .child(div().h(30).px(6).rounded(6).border_1().border_color(t.input).child(Input.new(this.path).h_full().text_size(12)))
            .child(div().h(30).px(6).rounded(6).border_1().border_color(t.input).child(Input.new(this.setup).h_full().text_size(12)))
            .child(h_flex().gap(2).items_center()
              .child(div().flex_1().child(text("Rules stay in Herdr's local state. Turn on opens a tab in that checkout and runs in your login shell.", t.dim, 11)))
              .when(this.editing != null, el => el.child(button("cancel-edit", "Cancel", cx => { this.clearForm(); cx.notify(); })))
              .child(button("save-rule", this.editing != null ? "Save rule" : "Add rule", cx => this.saveRule(cx), "primary"))))));
  }
}
