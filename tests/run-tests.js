"use strict";
/*
 * UniBio Purchase — automated test suite.
 *
 * Runs the real "UniBio Purchase - with Stock.html" (and login.html) inside
 * jsdom against an in-memory fake of the Supabase backend used by the app:
 *   - auth.signInWithPassword / getSession / signOut
 *   - from("app_profiles")...maybeSingle()
 *   - rpc("initialize_shared_state") / rpc("save_shared_state") with
 *     optimistic version checking, exactly like supabase-schema.sql.
 *
 * The fake server state is shared between page instances, so cross-system
 * behaviour (the original "POs don't show on another system" bug) is tested
 * by loading a second page against the same fake server.
 *
 * Run:  npm test        (or: node tests/run-tests.js)
 * Out:  console report + tests/results.json
 */
const fs = require("fs");
const path = require("path");
const { JSDOM, VirtualConsole } = require("jsdom");

const ROOT = path.join(__dirname, "..");
const appHtml = fs.readFileSync(path.join(ROOT, "UniBio Purchase - with Stock.html"), "utf8");
const loginHtml = fs.readFileSync(path.join(ROOT, "login.html"), "utf8");
const clientJs = fs.readFileSync(path.join(ROOT, "supabase-client.js"), "utf8");

/* ---------------- tiny test framework ---------------- */
const tests = [];
function test(name, fn) { tests.push({ name, fn }); }
function assert(cond, msg) { if (!cond) throw new Error(msg || "assertion failed"); }
function eq(actual, expected, msg) {
  if (actual !== expected) throw new Error(`${msg || "values differ"} — expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitFor(fn, timeout = 8000, label = "condition") {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    try { const v = fn(); if (v) return v; } catch (e) { /* not ready yet */ }
    await sleep(25);
  }
  throw new Error("Timed out waiting for " + label);
}

/* ---------------- fake Supabase server ---------------- */
function publicUser(u) { return { id: u.id, email: u.email, user_metadata: u.user_metadata || {} }; }
function makeFakeServer() {
  const server = { stateData: null, version: 0, users: new Map(), sessionEmail: null, calls: [] };
  server.addUser = (email, password, profile, meta) => {
    const u = { id: "user-" + (server.users.size + 1), email, password, profile: profile || null, user_metadata: meta || {} };
    server.users.set(email, u);
    return u;
  };
  server.client = {
    auth: {
      signInWithPassword: async ({ email, password }) => {
        server.calls.push({ m: "signInWithPassword", email });
        const u = server.users.get(email);
        if (!u || u.password !== password) return { data: { user: null, session: null }, error: { message: "Invalid login credentials" } };
        server.sessionEmail = email;
        return { data: { user: publicUser(u), session: { user: publicUser(u) } }, error: null };
      },
      getSession: async () => {
        const u = server.sessionEmail ? server.users.get(server.sessionEmail) : null;
        return { data: { session: u ? { user: publicUser(u) } : null }, error: null };
      },
      signOut: async () => { server.sessionEmail = null; return { error: null }; },
    },
    from: () => ({
      select: () => ({
        eq: (col, val) => ({
          maybeSingle: async () => {
            const u = [...server.users.values()].find(x => x.id === val);
            return { data: u ? u.profile : null, error: null };
          },
        }),
      }),
    }),
    rpc: async (fn, args) => {
      server.calls.push({ m: "rpc", fn, expected: args && args.p_expected_version });
      if (fn === "resolve_login_email") {
        const username = String(args && args.p_username || "").trim().toLowerCase();
        const user = [...server.users.values()].find(u =>
          u.profile && String(u.profile.username || "").trim().toLowerCase() === username
        );
        return { data: user ? user.email : null, error: null };
      }
      if (fn === "initialize_shared_state") {
        if (server.stateData === null) {
          server.stateData = JSON.parse(JSON.stringify(args.p_initial_data));
          server.version = 1;
        }
        return { data: { data: JSON.parse(JSON.stringify(server.stateData)), version: server.version }, error: null };
      }
      if (fn === "save_shared_state") {
        if (args.p_expected_version !== server.version) {
          return { data: null, error: { message: "Shared data changed. Reload the page before saving again." } };
        }
        server.stateData = JSON.parse(JSON.stringify(args.p_data));
        server.version += 1;
        return { data: server.version, error: null };
      }
      return { data: null, error: { message: "unknown rpc " + fn } };
    },
  };
  server.addUser("manager@unibio.in", "Manager@123", { username: "manager", display_name: "Dr. K. Ramesh", role: "Hatchery Manager", site: "Unibio (India) Hatcheries Pvt Ltd" });
  server.addUser("purchase@unibio.in", "Purchase@123", { username: "purchase", display_name: "Ranjith", role: "Purchase Executive", site: "Unit 2" });
  server.addUser("store@unibio.in", "Store@123", { username: "store", display_name: "Store In-charge", role: "Store In-charge", site: "Unit 2" });
  server.addUser("noprofile@unibio.in", "Secret@123", null);
  return server;
}

/* ---------------- page harness ---------------- */
function freshApp(opts = {}) {
  const server = opts.server || makeFakeServer();
  const vc = new VirtualConsole(); // swallow jsdom "not implemented" noise
  const dom = new JSDOM(opts.html || appHtml, {
    url: "http://localhost/",
    runScripts: "dangerously",
    pretendToBeVisual: true,
    virtualConsole: vc,
    beforeParse(window) {
      window.matchMedia = q => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {} });
      window.scrollTo = () => {};
      window.print = () => {};
      window.__confirmResult = true;
      window.confirm = () => window.__confirmResult;
      if (!opts.noSupabase) {
        if (opts.sessionEmail) server.sessionEmail = opts.sessionEmail;
        window.supabase = { createClient: () => server.client };
        window.UNIBIO_SUPABASE_CONFIG = { url: "https://fake.supabase.co", anonKey: "fake-anon-key" };
      }
      // Load the REAL supabase-client.js glue (profile helpers + client wiring).
      try { window.eval(clientJs); } catch (e) { window.__clientEvalError = String(e); }
    },
  });
  const { window } = dom;
  const doc = window.document;
  const run = code => window.eval(code);
  return {
    dom, window, server, run, doc,
    close() { try { dom.window.close(); } catch (e) {} },
    async waitReady() {
      await waitFor(() => run("typeof S !== 'undefined' && typeof sendPO === 'function'"), 8000, "app boot");
    },
    async waitLoggedIn() {
      await this.waitReady();
      await waitFor(() => doc.getElementById("app").style.display === "grid", 8000, "app visible after login");
    },
    async awaitSave() {
      await run("stateSaveQueue");
      await sleep(20);
    },
    async loginViaUI(email, password) {
      doc.getElementById("appUsername").value = email;
      doc.getElementById("appPassword").value = password;
      run("handleAppLogin({preventDefault(){}})");
      await waitFor(() => doc.getElementById("app").style.display === "grid", 8000, "login completes");
    },
  };
}

const SITE = "Unibio (India) Hatcheries Pvt Ltd";
function setD(app, over) {
  const d = Object.assign({
    id: null, date: app.run("today()"), site: SITE, vendor: "Priyanka Enterprises", ship: SITE,
    items: [{ dept: "WATER SECTION", item: "Krill", qty: 2, unit: "Kg", rate: 551.25, gst: 0 }],
  }, over || {});
  app.run("D = " + JSON.stringify(d));
  return d;
}
async function createPO(app, over, approve) {
  setD(app, over);
  app.run("sendPO()");
  const id = app.run("S.pos[S.pos.length-1].id");
  if (approve) { app.run(`decide("po","${id}","Approved")`); }
  await app.awaitSave();
  return id;
}

/* ================= AUTH ================= */
test("boot: logged-out shows login screen, seed vendors present, no POs", async () => {
  const app = freshApp();
  try {
    await waitFor(() => app.doc.getElementById("loginScreen").style.display === "flex", 8000, "login screen");
    eq(app.doc.getElementById("app").style.display, "none");
    eq(app.run("S.pos.length"), 0);
    eq(app.run("S.vendors.length"), 5);
    eq(app.run("typeof S.pr.Unibio"), "object");
  } finally { app.close(); }
});

test("auth: valid username signs in, profile applied, nav rendered", async () => {
  const app = freshApp();
  try {
    await app.loginViaUI("manager", "Manager@123");
    eq(app.run("currentUser && currentUser.name"), "Dr. K. Ramesh");
    eq(app.run("currentUser && currentUser.role"), "Hatchery Manager");
    eq(app.run("currentUser && currentUser.site"), SITE);
    assert(app.doc.getElementById("nav").innerHTML.includes("Dashboard"), "nav rendered");
    assert(app.server.calls.some(c => c.m === "signInWithPassword"), "signInWithPassword called");
    assert(app.server.calls.some(c => c.m === "rpc" && c.fn === "resolve_login_email"), "username lookup called");
    assert(app.server.stateData && Array.isArray(app.server.stateData.pos), "shared state initialized on server");
  } finally { app.close(); }
});

test("auth: Store In-charge sees only inventory tabs and cannot navigate elsewhere", async () => {
  const app = freshApp();
  try {
    await app.loginViaUI("store", "Store@123");
    const nav = app.doc.getElementById("nav").innerHTML;
    assert(nav.includes("GRN &amp; Bill Entry"), "GRN tab visible");
    assert(nav.includes("All GRN"), "All GRN tab visible");
    assert(nav.includes("In &amp; Out View"), "In & Out View tab visible");
    assert(nav.includes("Reports (Daily &amp; Monthly)"), "reports tab visible");
    assert(!nav.includes("Dashboard"), "dashboard hidden");
    assert(!nav.includes("PO"), "PO hidden");
    assert(!nav.includes("Product Master"), "product master hidden");
    app.run("go('po')");
    eq(app.run("cur"), "grnbill");
    assert(app.doc.getElementById("toast").textContent.includes("do not have access"), "denied navigation notified");
  } finally { app.close(); }
});

test("auth: wrong password rejected with server error, no session", async () => {
  const app = freshApp();
  try {
    await app.waitReady();
    app.doc.getElementById("appUsername").value = "manager@unibio.in";
    app.doc.getElementById("appPassword").value = "WRONG";
    app.run("handleAppLogin({preventDefault(){}})");
    await waitFor(() => app.doc.getElementById("appLoginMsg").textContent.includes("Invalid login credentials"), 8000, "error banner");
    eq(app.run("currentUser === null"), true);
    eq(app.doc.getElementById("app").style.display, "none");
  } finally { app.close(); }
});

test("auth: unknown email rejected (no generic fallback login)", async () => {
  const app = freshApp();
  try {
    await app.waitReady();
    app.doc.getElementById("appUsername").value = "stranger@example.com";
    app.doc.getElementById("appPassword").value = "anything1";
    app.run("handleAppLogin({preventDefault(){}})");
    await waitFor(() => app.doc.getElementById("appLoginMsg").textContent.length > 0, 8000, "error banner");
    eq(app.run("currentUser === null"), true);
  } finally { app.close(); }
});

test("auth: account without app profile is signed out with guidance", async () => {
  const app = freshApp();
  try {
    await app.waitReady();
    app.doc.getElementById("appUsername").value = "noprofile@unibio.in";
    app.doc.getElementById("appPassword").value = "Secret@123";
    app.run("handleAppLogin({preventDefault(){}})");
    await waitFor(() => app.doc.getElementById("appLoginMsg").textContent.includes("no UniBio profile"), 8000, "no-profile banner");
    eq(app.run("currentUser === null"), true);
    eq(app.server.sessionEmail, null);
  } finally { app.close(); }
});

test("auth helpers: profile display-name and role fallbacks (supabase-client.js)", async () => {
  const app = freshApp();
  try {
    await app.waitReady();
    eq(app.run("window.unibioProfileDisplayName({display_name:'Asha'}, {email:'asha@unibio.in'})"), "Asha");
    eq(app.run("window.unibioProfileDisplayName({display_name:'asha@unibio.in'}, {email:'asha@unibio.in', user_metadata:{full_name:'Asha K'}})"), "Asha K");
    eq(app.run("window.unibioProfileDisplayName(null, {email:'asha.kumar@unibio.in'})"), "Asha Kumar");
    eq(app.run("window.unibioProfileRole({role:''}, {user_metadata:{role:'Store In-charge'}})"), "Store In-charge");
    eq(app.run("window.unibioProfileRole({role:'Staff'}, {user_metadata:{}})"), "Staff");
    eq(app.run("window.unibioProfileRole(null, {})"), "Staff");
  } finally { app.close(); }
});

test("degraded mode: Supabase client missing -> login blocked, save() refuses & writes nothing locally", async () => {
  const app = freshApp({ noSupabase: true });
  try {
    await app.waitReady();
    await waitFor(() => app.doc.getElementById("appLoginMsg").textContent.includes("could not load"), 8000, "unavailable banner");
    app.run("save()");
    await waitFor(() => app.doc.getElementById("toast").textContent.includes("Shared data is unavailable"), 8000, "save toast");
    eq(app.run("localStorage.getItem(KEY)"), null);
  } finally { app.close(); }
});

/* ================= PO MATH & CRUD ================= */
test("PO math: line subtotal, GST amount, line total, PO total", async () => {
  const app = freshApp({ sessionEmail: "manager@unibio.in" });
  try {
    await app.waitLoggedIn();
    const item = { qty: 10, rate: 100, gst: 18 };
    eq(app.run(`lineSubtotal(${JSON.stringify(item)})`), 1000);
    eq(app.run(`gstAmount(${JSON.stringify(item)})`), 180);
    eq(app.run(`lineTotal(${JSON.stringify(item)})`), 1180);
    eq(app.run("total({items:[{qty:2,rate:50,gst:0},{qty:1,rate:100,gst:10}]})"), 210);
    eq(app.run("subtotal({items:[{qty:2,rate:50,gst:0}]})"), 100);
  } finally { app.close(); }
});

test("PO create: valid PO saved locally and to shared server state", async () => {
  const app = freshApp({ sessionEmail: "manager@unibio.in" });
  try {
    await app.waitLoggedIn();
    await app.awaitSave();
    const v0 = app.server.version;
    const id = await createPO(app, {}, false);
    eq(id, "1636");
    eq(app.run(`po("${id}").status`), "Pending");
    eq(app.run(`po("${id}").vendor`), "Priyanka Enterprises");
    assert(app.server.version > v0, "server version advanced");
    eq(app.server.stateData.pos.length, 1);
    eq(app.server.stateData.pos[0].id, "1636");
  } finally { app.close(); }
});

test("PO create validation: supplier, qty, GST range and shipping site enforced", async () => {
  const app = freshApp({ sessionEmail: "manager@unibio.in" });
  try {
    await app.waitLoggedIn();
    const n0 = app.run("S.pos.length");
    setD(app, { vendor: "" }); app.run("sendPO()");
    setD(app, { items: [{ dept: "WATER SECTION", item: "Krill", qty: 0, unit: "Kg", rate: 10, gst: 0 }] }); app.run("sendPO()");
    setD(app, { items: [{ dept: "WATER SECTION", item: "Krill", qty: 1, unit: "Kg", rate: 10, gst: 101 }] }); app.run("sendPO()");
    setD(app, { ship: "Nowhere" }); app.run("sendPO()");
    eq(app.run("S.pos.length"), n0);
  } finally { app.close(); }
});

test("PO edit: revision increments and PO returns to Pending", async () => {
  const app = freshApp({ sessionEmail: "manager@unibio.in" });
  try {
    await app.waitLoggedIn();
    const id = await createPO(app, {}, true);
    eq(app.run(`po("${id}").status`), "Approved");
    app.run(`editPO("${id}","po")`);
    app.run("D.items[0].qty = 99");
    app.run("sendPO()");
    await app.awaitSave();
    eq(app.run(`po("${id}").rev`), 1);
    eq(app.run(`po("${id}").status`), "Pending");
    eq(app.run(`po("${id}").items[0].qty`), 99);
  } finally { app.close(); }
});

test("approval: pending count tracks PO approvals", async () => {
  const app = freshApp({ sessionEmail: "manager@unibio.in" });
  try {
    await app.waitLoggedIn();
    eq(app.run("pending()"), 0);
    const a = await createPO(app, {}, false);
    await createPO(app, { vendor: "Sri Balaji Chemicals" }, false);
    eq(app.run("pending()"), 2);
    app.run(`decide("po","${a}","Approved")`);
    await app.awaitSave();
    eq(app.run("pending()"), 1);
    eq(app.run(`po("${a}").status`), "Approved");
  } finally { app.close(); }
});

test("PO delete: blocked when GRN exists, allowed otherwise; copyPO clones cleanly", async () => {
  const app = freshApp({ sessionEmail: "manager@unibio.in" });
  try {
    await app.waitLoggedIn();
    const withGrn = await createPO(app, {}, true);
    app.run(`G = {po:"${withGrn}", date: today(), by:"Tester", items:[{item:"Krill", poq:2, rec:2, acc:2, reason:""}]}`);
    app.run("sendGRN()");
    await app.awaitSave();
    app.run(`delPO("${withGrn}")`);
    assert(app.run(`!!po("${withGrn}")`), "PO with GRN must not be deleted");
    const plain = await createPO(app, {}, false);
    app.run(`delPO("${plain}")`);
    eq(app.run(`po("${plain}")`), undefined);
    app.run(`copyPO("${withGrn}")`);
    eq(app.run("D.id"), null);
    eq(app.run("'status' in D"), false);
  } finally { app.close(); }
});

test("PO status: shipping-site filter limits rows to the selected site", async () => {
  const app = freshApp({ sessionEmail: "manager@unibio.in" });
  try {
    await app.waitLoggedIn();
    const ravi = await createPO(app, { site: SITE, ship: "Ravi Hatcheries" }, true);
    const main = await createPO(app, { site: "Ravi Hatcheries", ship: SITE }, true);
    const filtered = app.run("sf='Ravi Hatcheries'; statusView()");
    assert(filtered.includes(`>${ravi} `), "selected site PO is shown");
    assert(!filtered.includes(`>${main} `), "other site PO is hidden");
    const all = app.run("sf=''; statusView()");
    assert(all.includes(`>${ravi} `) && all.includes(`>${main} `), "all sites shows every PO");
  } finally { app.close(); }
});

/* ================= SHARED STATE / MULTI-SYSTEM ================= */
test("multi-system sync: PO created on system A appears on system B (original bug regression)", async () => {
  const server = makeFakeServer();
  const a = freshApp({ server, sessionEmail: "manager@unibio.in" });
  let b = null;
  try {
    await a.waitLoggedIn();
    const id = await createPO(a, {}, false);
    b = freshApp({ server, sessionEmail: "purchase@unibio.in" });
    await b.waitLoggedIn();
    assert(b.run(`S.pos.some(p => p.id === "${id}")`), "PO from system A visible on system B");
    eq(b.run("S.pos.length"), 1);
    eq(b.run("S.vendors.length"), 5);
  } finally { a.close(); if (b) b.close(); }
});

test("shared state: stale writer is blocked by version conflict", async () => {
  const server = makeFakeServer();
  const a = freshApp({ server, sessionEmail: "manager@unibio.in" });
  const b = freshApp({ server, sessionEmail: "purchase@unibio.in" });
  try {
    await a.waitLoggedIn();
    await b.waitLoggedIn();
    await createPO(a, { vendor: "Priyanka Enterprises" }, false);
    // B still holds the old version; its save must be rejected and blocked.
    setD(b, { vendor: "Sri Balaji Chemicals" });
    b.run("sendPO()");
    await waitFor(() => b.run("stateSaveBlocked === true"), 8000, "B blocked");
    eq(server.stateData.pos.length, 1);
    eq(server.stateData.pos[0].vendor, "Priyanka Enterprises");
  } finally { a.close(); b.close(); }
});

/* ================= GRN & BILL ================= */
test("GRN submit: record created, accepted qty synced into stock, then editable", async () => {
  const app = freshApp({ sessionEmail: "manager@unibio.in" });
  try {
    await app.waitLoggedIn();
    const id = await createPO(app, {
      items: [
        { dept: "WATER SECTION", item: "Krill", qty: 2, unit: "Kg", rate: 551.25, gst: 0 },
        { dept: "WATER SECTION", item: "Scallops", qty: 1, unit: "Kg", rate: 1890, gst: 0 },
      ],
    }, true);
    app.run(`G = {po:"${id}", date: today(), by:"Tester", items:[
      {item:"Krill", poq:2, rec:2, acc:2, reason:""},
      {item:"Scallops", poq:1, rec:1, acc:0, reason:"damaged in transit"}]}`);
    app.run("sendGRN()");
    await app.awaitSave();
    eq(app.run("S.grns.length"), 1);
    eq(app.run(`S.grns[0].id`), "GRN-" + id);
    eq(app.run(`S.mv.filter(m => m.source === "GRN" && m.grn === "GRN-${id}").length`), 1);
    eq(app.run(`S.mv.find(m => m.source === "GRN").qty`), 2);
    eq(app.run(`S.mv.find(m => m.source === "GRN").rate`), 551.25);
    // edit GRN: reduce accepted qty to 1 -> stock movement re-synced
    app.run(`editGRN("GRN-${id}")`);
    app.run(`G.items[0].acc = 1; G.items[0].reason = "short received"`);
    app.run("sendGRN()");
    await app.awaitSave();
    eq(app.run("S.grns.length"), 1);
    eq(app.run(`S.mv.find(m => m.source === "GRN").qty`), 1);
  } finally { app.close(); }
});

test("GRN and bill entry: shipping-site details are shown and persisted", async () => {
  const app = freshApp({ sessionEmail: "manager@unibio.in" });
  try {
    await app.waitLoggedIn();
    const id = await createPO(app, { site: SITE, ship: "Ravi Hatcheries" }, true);
    app.run(`G={po:"${id}",date:today(),by:"Tester",items:[{item:"Krill",poq:2,rec:2,acc:2,reason:""}]}`);
    const grn = app.run("grnView()");
    assert(grn.includes('value="Ravi Hatcheries"'), "GRN entry shows PO shipping site");
    app.run("sendGRN()");
    await app.awaitSave();
    app.run(`B={inv:"INV-1",date:today(),po:"${id}",by:"Tester"}`);
    const bill = app.run("billView()");
    assert(bill.includes('value="Ravi Hatcheries"'), "bill entry shows PO shipping site");
    app.run("sendBill()");
    await app.awaitSave();
    eq(app.run("S.bills[0].site"), "Ravi Hatcheries");
  } finally { app.close(); }
});

test("GRN validation: accepted>received, missing rejection reason, locked month all blocked", async () => {
  const app = freshApp({ sessionEmail: "manager@unibio.in" });
  try {
    await app.waitLoggedIn();
    const id = await createPO(app, {}, true);
    app.run(`G = {po:"${id}", date: today(), by:"Tester", items:[{item:"Krill", poq:2, rec:1, acc:2, reason:""}]}`);
    app.run("sendGRN()");
    eq(app.run("S.grns.length"), 0);
    app.run(`G = {po:"${id}", date: today(), by:"Tester", items:[{item:"Krill", poq:2, rec:2, acc:1, reason:""}]}`);
    app.run("sendGRN()");
    eq(app.run("S.grns.length"), 0);
    app.run(`S.lock[lkey(today().slice(0,7), stockSite(po("${id}")))] = {by:"Tester", on: today()}`);
    app.run(`G = {po:"${id}", date: today(), by:"Tester", items:[{item:"Krill", poq:2, rec:2, acc:2, reason:""}]}`);
    app.run("sendGRN()");
    eq(app.run("S.grns.length"), 0);
  } finally { app.close(); }
});

test("GRN: duplicate GRN for same PO is blocked [BUG B6]", async () => {
  const app = freshApp({ sessionEmail: "manager@unibio.in" });
  try {
    await app.waitLoggedIn();
    const id = await createPO(app, {}, true);
    const mk = () => app.run(`G = {po:"${id}", date: today(), by:"Tester", items:[{item:"Krill", poq:2, rec:2, acc:2, reason:""}]}; sendGRN()`);
    mk(); await app.awaitSave();
    mk(); await app.awaitSave();
    eq(app.run(`S.grns.filter(g => g.po === "${id}").length`), 1);
  } finally { app.close(); }
});

test("bill: entry logged against PO+GRN and synced", async () => {
  const app = freshApp({ sessionEmail: "manager@unibio.in" });
  try {
    await app.waitLoggedIn();
    const id = await createPO(app, {}, true);
    app.run(`G = {po:"${id}", date: today(), by:"Tester", items:[{item:"Krill", poq:2, rec:2, acc:2, reason:""}]}; sendGRN()`);
    await app.awaitSave();
    app.run(`B = {inv:"INV-T1", date: today(), po:"${id}", by:"Tester"}`);
    app.run("sendBill()");
    await app.awaitSave();
    eq(app.run("S.bills.length"), 1);
    eq(app.run("S.bills[0].grn"), "GRN-" + id);
    eq(app.server.stateData.bills.length, 1);
  } finally { app.close(); }
});

test("bill: PO without GRN is handled gracefully, no crash [BUG B5]", async () => {
  const app = freshApp({ sessionEmail: "manager@unibio.in" });
  try {
    await app.waitLoggedIn();
    const id = await createPO(app, {}, true);
    app.run(`B = {inv:"INV-X", date: today(), po:"${id}", by:"Tester"}`);
    let threw = false;
    try { app.run("sendBill()"); } catch (e) { threw = true; }
    eq(threw, false, "sendBill must not throw for PO without GRN");
    eq(app.run("S.bills.length"), 0);
  } finally { app.close(); }
});

/* ================= STOCK ================= */
test("stockCalc: weighted-average valuation, negative & low-stock flags", async () => {
  const app = freshApp({ sessionEmail: "manager@unibio.in" });
  try {
    await app.waitLoggedIn();
    app.run(`S.mv.push(
      {id:"TMV1",type:"IN",date:"2026-12-01",site:"${SITE}",item:"TestOil",unit:"Litre",qty:10,rate:100,by:"T"},
      {id:"TMV2",type:"IN",date:"2026-12-02",site:"${SITE}",item:"TestOil",unit:"Litre",qty:10,rate:200,by:"T"},
      {id:"TMV3",type:"ISSUE",date:"2026-12-03",site:"${SITE}",item:"TestOil",unit:"Litre",qty:-5,rate:0,by:"T"},
      {id:"TMV4",type:"ISSUE",date:"2026-12-01",site:"${SITE}",item:"NegItem",unit:"Kg",qty:-3,rate:0,by:"T"})`);
    const calc = app.run(`stockCalc("${SITE}","2026-12")`);
    const oil = calc.rows.find(r => r.item === "TestOil");
    assert(oil, "TestOil row present");
    eq(oil.cq, 15);
    eq(oil.cv, 2250);
    eq(oil.avg, 150);
    eq(calc.rows.find(r => r.item === "NegItem").st, "Negative");
    app.run(`S.min[mkey("${SITE}","TestOil","Litre")] = 999`);
    const calc2 = app.run(`stockCalc("${SITE}","2026-12")`);
    eq(calc2.rows.find(r => r.item === "TestOil").st, "Low");
  } finally { app.close(); }
});

test("stock entry: IN rate derived from total cost; over-issue and future dates blocked", async () => {
  const app = freshApp({ sessionEmail: "manager@unibio.in" });
  try {
    await app.waitLoggedIn();
    app.run(`SE = {...blankSE(), type:"IN", date: today(), site:"${SITE}", item:"EntryOil", unit:"Litre", qty:"10", total:"500", by:"Tester"}`);
    app.run("saveSE()");
    const m = app.run(`S.mv.find(x => x.item === "EntryOil")`);
    assert(m, "IN movement recorded");
    eq(m.qty, 10);
    eq(m.rate, 50);
    const n1 = app.run("S.mv.length");
    app.run(`SE = {...blankSE(), type:"ISSUE", date: today(), site:"${SITE}", item:"EntryOil", unit:"Litre", qty:"999", by:"Tester"}`);
    app.run("saveSE()");
    eq(app.run("S.mv.length"), n1);
    app.run(`SE = {...blankSE(), type:"IN", date:"2099-01-01", site:"${SITE}", item:"EntryOil", unit:"Litre", qty:"1", total:"10", by:"Tester"}`);
    app.run("saveSE()");
    eq(app.run("S.mv.length"), n1);
  } finally { app.close(); }
});

test("categories: auto-guess from product name", async () => {
  const app = freshApp({ sessionEmail: "manager@unibio.in" });
  try {
    await app.waitLoggedIn();
    eq(app.run(`guessCat("Surf")`), "Disinfectants");
    eq(app.run(`guessCat("Diesel")`), "Fuel");
    eq(app.run(`guessCat("Artemia")`), "Larval Feeds");
    eq(app.run(`guessCat("Squid")`), "Maturation feed");
    eq(app.run(`guessCat("ZzzUnknown")`), "Others");
  } finally { app.close(); }
});

/* ================= PRODUCT MASTER / VENDORS / SITES ================= */
test("product master: add product, duplicate guard, price update, synced", async () => {
  const app = freshApp({ sessionEmail: "manager@unibio.in" });
  try {
    await app.waitLoggedIn();
    app.run(`PM = {site:"${SITE}", sup:"TestSupplier", nsup:"", name:"TestProd", pack:"1 kg", price:"100", gst:"18", flt:""}`);
    app.run("pmAdd()");
    const arr = app.run(`S.pr[siteKey("${SITE}")]["TestSupplier"]`);
    eq(arr.length, 1);
    eq(arr[0][2], 100);
    eq(arr[0][3], 18);
    app.run(`PM.name = "TestProd"; PM.pack = "1 kg"; PM.price = "100"; PM.gst = "18"; pmAdd()`);
    eq(app.run(`S.pr[siteKey("${SITE}")]["TestSupplier"].length`), 1);
    const si = app.run(`Object.keys(S.pr[siteKey("${SITE}")]).indexOf("TestSupplier")`);
    app.run(`pmPrice(${si},0,"120")`);
    eq(app.run(`S.pr[siteKey("${SITE}")]["TestSupplier"][0][2]`), 120);
    await app.awaitSave();
    assert(app.server.stateData.pr[app.run(`siteKey("${SITE}")`)]["TestSupplier"], "product master synced to server");
  } finally { app.close(); }
});

test("quote comparison: manual suppliers, items and lowest total are shown", async () => {
  const app = freshApp({ sessionEmail: "manager@unibio.in" });
  try {
    await app.waitLoggedIn();
    app.run(`QC_NEW = {category:"__new",newCategory:"Packaging",title:"Manual test",date:"2026-12-21",gst:"18",pricesIncludeGst:false,suppliers:[{id:"a",name:"Supplier A"},{id:"b",name:"Supplier B"}]}`);
    assert(app.run("quoteComparisonCreateView()").includes("+ Add category"), "custom category option rendered");
    assert(!app.run("quoteComparisonCreateView()").includes("Prices I'll enter already include GST"), "GST-included checkbox removed");
    app.run("createQuoteComparison()");
    const id = app.run("QC_SELECTED");
    app.run(`addQuoteItem("${id}")`);
    const itemId = app.run(`S.quoteComparisons[0].items[0].id`);
    app.run(`window.scrollTo = (x,y) => { window.__scrollCall = [x,y]; }; Object.defineProperty(window,"scrollY",{configurable:true,value:420}); updateQuoteItem("${id}","${itemId}","product","Test Product")`);
    eq(app.run(`window.__scrollCall[1]`), 420);
    app.run(`updateQuoteItem("${id}","${itemId}","qty","2")`);
    app.run(`updateQuotePrice("${id}","${itemId}","a","100")`);
    app.run(`updateQuotePrice("${id}","${itemId}","b","80")`);
    const html = app.doc.getElementById("main").innerHTML;
    assert(html.includes("Supplier A"), "manual supplier rendered");
    assert(html.includes("Supplier B"), "second manual supplier rendered");
    assert(html.includes("Lowest"), "lowest result marked");
    assert(html.includes("Lowest total supplier: Supplier B"), "lowest supplier calculated");
    assert(html.includes("₹236.00"), "GST-inclusive payable calculated");
    assert(html.includes("Download PDF"), "PDF print action rendered");
    assert(html.includes("Download Word"), "Word export action rendered");
    assert(app.doc.getElementById("nav").innerHTML.includes("Quote Comparison"), "quote comparison tab rendered");
    eq(app.run(`S.quoteComparisons[0].category`), "Packaging");
    assert(app.run(`S.quoteCategories.includes("Packaging")`), "custom category saved");
    const report = app.run(`quoteReportHtml(S.quoteComparisons[0])`);
    assert(report.includes("Supplier B"), "Word report content generated");
    assert(report.includes("</body></html>"), "Word report closes its HTML document");
    eq(app.run(`S.quoteComparisons[0].items[0].prices.b`), 80);
  } finally { app.close(); }
});

test("vendor: new vendor goes Pending, approval marks approved", async () => {
  const app = freshApp({ sessionEmail: "manager@unibio.in" });
  try {
    await app.waitLoggedIn();
    app.run(`V = {code:"VEN-77", name:"New Traders", address:"", state:"Tamil Nadu", country:"India", pincode:"", pan:"", gst:"", email:"", contact:""}`);
    app.run("saveV()");
    eq(app.run(`S.vendors.find(v => v.code === "VEN-77").ok`), 0);
    assert(app.run("pending()") >= 1, "pending count includes new vendor");
    app.run(`decide("v","VEN-77",1)`);
    await app.awaitSave();
    eq(app.run(`S.vendors.find(v => v.code === "VEN-77").ok`), 1);
  } finally { app.close(); }
});

test("vendor delete: used vendor blocked even with state-suffix name variant [BUG B14]; unused vendor deletable", async () => {
  const app = freshApp({ sessionEmail: "manager@unibio.in" });
  try {
    await app.waitLoggedIn();
    await createPO(app, { vendor: "Priyanka Enterprises" }, false);
    app.run(`delVendor("VEN-02")`); // "Priyanka Enterprises - TN" used by PO above
    assert(app.run(`S.vendors.some(v => v.code === "VEN-02")`), "VEN-02 must be blocked (in use via name variant)");
    app.run(`delVendor("VEN-01")`); // Aquabios Enterprises: unused
    eq(app.run(`S.vendors.some(v => v.code === "VEN-01")`), false);
  } finally { app.close(); }
});

test("vendor edit: edits the intended vendor even after list changes [BUG B8]", async () => {
  const app = freshApp({ sessionEmail: "manager@unibio.in" });
  try {
    await app.waitLoggedIn();
    app.run(`go("vendors")`);
    const edits = [...app.doc.querySelectorAll("button")].filter(b => b.textContent.trim() === "Edit");
    eq(edits.length, 5);
    edits[2].click(); // VEN-03 ("Southern India Aquaculture")
    app.run(`delVendor("VEN-01")`); // earlier vendor removed -> indices shift
    app.run(`V.name = "Changed Name"`);
    app.run("saveV()");
    await app.awaitSave();
    eq(app.run(`S.vendors.find(v => v.code === "VEN-03").name`), "Changed Name");
    eq(app.run(`S.vendors.find(v => v.code === "VEN-04").name`), "Lashi Export Limited");
  } finally { app.close(); }
});

test("sites: list deduplicated (no duplicate site names) and every site has a product bucket", async () => {
  const app = freshApp({ sessionEmail: "manager@unibio.in" });
  try {
    await app.waitLoggedIn();
    eq(app.run(`SITES.filter(s => s[1] === "${SITE}").length`), 1);
    eq(app.run(`new Set(SITEN).size === SITEN.length`), true);
    eq(app.run(`SITEN.join("|")`), app.run(`SHIP.join("|")`));
    eq(app.run(`SITES.every(s => S.pr[s[0]])`), true);
  } finally { app.close(); }
});

test("PO list month default: current month on first load, not last PO month [BUG B7]", async () => {
  const server = makeFakeServer();
  const a = freshApp({ server, sessionEmail: "manager@unibio.in" });
  let b = null;
  try {
    await a.waitLoggedIn();
    server.stateData.pos.push({ id: "100", date: "2020-01-15", site: SITE, vendor: "OldVendor", ship: SITE, status: "Approved", rev: 0, items: [] });
    server.version += 1;
    a.close();
    b = freshApp({ server, sessionEmail: "manager@unibio.in" });
    await b.waitLoggedIn();
    b.run("initYM()");
    const t = b.run("today()");
    eq(b.run("yr"), t.slice(0, 4));
    eq(b.run("mon"), +t.slice(5, 7) - 1);
    // backdated PO created now is visible in its own month filter
    setD(b, { date: "2020-01-20" });
    b.run("sendPO()");
    eq(b.run(`inYM("2020-01-20")`), true);
  } finally { if (b) b.close(); }
});

/* ================= MISC ================= */
test("misc: esc() HTML-escapes; TODAY format", async () => {
  const app = freshApp({ sessionEmail: "manager@unibio.in" });
  try {
    await app.waitLoggedIn();
    eq(app.run(`esc('<a href="x">&</a>')`), "&lt;a href=&quot;x&quot;&gt;&amp;&lt;/a&gt;");
    assert(/^\d{4}-\d{2}-\d{2}$/.test(app.run("today()")), "today() returns YYYY-MM-DD");
  } finally { app.close(); }
});

test("login.html: signs in through Supabase with entered email", async () => {
  const server = makeFakeServer();
  const app = freshApp({ html: loginHtml, server });
  try {
    await waitFor(() => app.run("typeof handleLogin === 'function'"), 8000, "login.html boot");
    app.doc.getElementById("username").value = "purchase@unibio.in";
    app.doc.getElementById("password").value = "Purchase@123";
    app.run("handleLogin({preventDefault(){}})");
    await waitFor(() => server.sessionEmail === "purchase@unibio.in", 8000, "session established");
    assert(server.calls.some(c => c.m === "signInWithPassword" && c.email === "purchase@unibio.in"), "credentials passed to Supabase");
  } finally { app.close(); }
});

test("login.html: signs in through Supabase with entered username", async () => {
  const server = makeFakeServer();
  const app = freshApp({ html: loginHtml, server });
  try {
    await waitFor(() => app.run("typeof handleLogin === 'function'"), 8000, "login.html boot");
    app.doc.getElementById("username").value = "purchase";
    app.doc.getElementById("password").value = "Purchase@123";
    app.run("handleLogin({preventDefault(){}})");
    await waitFor(() => server.sessionEmail === "purchase@unibio.in", 8000, "session established");
    assert(server.calls.some(c => c.m === "rpc" && c.fn === "resolve_login_email"), "username lookup called");
    assert(server.calls.some(c => c.m === "signInWithPassword" && c.email === "purchase@unibio.in"), "resolved email passed to Supabase");
  } finally { app.close(); }
});

/* ================= runner ================= */
(async () => {
  console.log("UniBio Purchase — automated test run");
  console.log("=".repeat(64));
  let pass = 0, fail = 0;
  const results = [];
  for (const t of tests) {
    try {
      await t.fn();
      pass++;
      results.push({ name: t.name, status: "PASS" });
      console.log("PASS  " + t.name);
    } catch (e) {
      fail++;
      results.push({ name: t.name, status: "FAIL", error: e.message });
      console.log("FAIL  " + t.name);
      console.log("      " + e.message);
    }
  }
  console.log("=".repeat(64));
  console.log(`Total: ${tests.length}  Passed: ${pass}  Failed: ${fail}`);
  fs.writeFileSync(path.join(__dirname, "results.json"), JSON.stringify({ total: tests.length, pass, fail, results }, null, 2));
  process.exit(fail ? 1 : 0);
})();
