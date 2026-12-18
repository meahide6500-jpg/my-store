// Backend for the store: products/settings/expenses + orders, saved in Netlify Blobs.
// Orders are one blob each (can never overwrite each other). Stock lives in the "store" blob
// and is updated with compare-and-swap (onlyIfMatch) + retry.
import { getStore } from "@netlify/blobs";

export const config = { path: "/api" };

const DEFAULT_PASS = "admin123"; // only works until the first admin login creates the store
const ORDER_PREFIX = "orders/";

const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });

/* ---------- storage helpers ---------- */
async function casUpdate(db, key, mutator) {
  for (let attempt = 0; attempt < 6; attempt++) {
    const entry = await db.getWithMetadata(key, { type: "json", consistency: "strong" });
    const current = entry ? entry.data : null;
    const res = mutator(current);
    if (res.error) return res;
    const opts = entry ? { onlyIfMatch: entry.etag } : { onlyIfNew: true };
    const w = await db.setJSON(key, res.next, opts);
    if (w.modified) return { ok: true, value: res.value, next: res.next };
    await new Promise((r) => setTimeout(r, 40 + Math.random() * 120));
  }
  return { error: "Server is busy, please try again." };
}

async function loadOrders(db) {
  const { blobs } = await db.list({ prefix: ORDER_PREFIX });
  const all = await Promise.all(blobs.map((b) => db.get(b.key, { type: "json", consistency: "strong" })));
  return all.filter(Boolean).sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
}

/* ---------- pure helpers ---------- */
const publicSettings = (s) => { const c = JSON.parse(JSON.stringify(s || {})); delete c.adminPass; return c; };
const publicProducts = (ps) => JSON.parse(JSON.stringify(ps || [])).map((p) => { p.variants.forEach((v) => delete v.cost); return p; });
const isAdmin = (store, pass) => String(pass || "") === String((store && store.settings && store.settings.adminPass) || DEFAULT_PASS);
const findVariant = (store, it) => { const p = store.products.find((x) => x.id === it.productId); return p && p.variants.find((x) => x.id === it.variantId); };
const clip = (x, n = 300) => String(x == null ? "" : x).trim().slice(0, n);
function newOrderId() {
  const d = new Date(Date.now() + 6 * 3600 * 1000).toISOString().slice(2, 10).replace(/-/g, ""); // Dhaka date
  return "ORD-" + d + "-" + (1000 + Math.floor(Math.random() * 9000));
}

/* ---------- actions ---------- */
async function placeOrder(db, req) {
  const o = req.order || {};
  const wanted = Array.isArray(o.items) ? o.items : [];
  if (!wanted.length) return { ok: false, error: "Your bag is empty." };
  const customerName = clip(o.customerName, 100), phone = clip(o.phone, 30);
  if (!customerName || !phone) return { ok: false, error: "Name and phone are required." };

  const r = await casUpdate(db, "store", (store) => {
    if (!store) return { error: "Store is not set up yet. Please try again later." };
    const next = JSON.parse(JSON.stringify(store));
    let subtotal = 0;
    const items = [];
    for (const it of wanted) {
      const qty = Math.floor(Number(it.qty));
      const p = next.products.find((x) => x.id === it.productId);
      const v = p && p.variants.find((x) => x.id === it.variantId);
      if (!v || !(qty >= 1)) return { error: "A product in your bag is no longer available.", products: publicProducts(store.products) };
      if (v.stock < qty) return { error: `Insufficient stock for ${p.name} (${v.color}/${v.size}).`, products: publicProducts(store.products) };
      v.stock -= qty;
      const price = Number(v.discountPrice || v.price);
      subtotal += price * qty;
      items.push({ productId: p.id, variantId: v.id, name: p.name, image: p.image, color: v.color, size: v.size, price, cost: v.cost, qty });
    }
    const s = next.settings;
    const zone = o.zone === "INSIDE_DHAKA" ? "INSIDE_DHAKA" : "OUTSIDE_DHAKA";
    let delivery = zone === "INSIDE_DHAKA" ? Number(s.insideDhakaCharge) : Number(s.outsideDhakaCharge);
    if (s.freeDeliveryOver && subtotal >= Number(s.freeDeliveryOver)) delivery = 0;
    next.version = (next.version || 0) + 1;
    return { next, value: { items, subtotal, delivery, zone } };
  });
  if (r.error) return { ok: false, error: r.error, products: r.products };

  const { items, subtotal, delivery, zone } = r.value;
  const order = {
    createdAt: new Date().toISOString(),
    customerName, phone, whatsapp: clip(o.whatsapp, 30) || phone,
    address: clip(o.address, 500), zone, paymentMethod: clip(o.paymentMethod, 40), txId: clip(o.txId, 60), note: clip(o.note, 500),
    items, subtotal, delivery, total: subtotal + delivery, status: "PENDING", stockDeducted: true,
  };
  for (let i = 0; i < 8; i++) {
    order.id = newOrderId();
    const w = await db.setJSON(ORDER_PREFIX + order.id, order, { onlyIfNew: true });
    if (w.modified) return { ok: true, order, products: publicProducts(r.next.products) };
  }
  // could not save the order: give the stock back
  await casUpdate(db, "store", (st) => {
    const next = JSON.parse(JSON.stringify(st));
    items.forEach((it) => { const v = findVariant(next, it); if (v) v.stock += it.qty; });
    next.version = (next.version || 0) + 1;
    return { next };
  });
  return { ok: false, error: "Could not save your order. Please try again." };
}

async function adminLoad(db, req) {
  const store = await db.get("store", { type: "json", consistency: "strong" });
  if (!isAdmin(store, req.pass)) return { ok: false, error: "Wrong password!" };
  return { ok: true, empty: !store, store, orders: await loadOrders(db), version: store ? store.version || 0 : 0 };
}

async function adminSave(db, req) {
  const d = req.data || {};
  if (!d.settings || !Array.isArray(d.products)) return { ok: false, error: "Invalid data." };
  const r = await casUpdate(db, "store", (store) => {
    if (!isAdmin(store, req.pass)) return { error: "Wrong password!" };
    const current = store ? store.version || 0 : 0;
    if (Number(req.version) !== current) return { error: "STALE" };
    const settings = { ...d.settings };
    if (!settings.adminPass) settings.adminPass = (store && store.settings.adminPass) || DEFAULT_PASS;
    return { next: { settings, products: d.products, expenses: Array.isArray(d.expenses) ? d.expenses : [], version: current + 1 } };
  });
  if (r.error === "STALE") return { ok: false, stale: true, error: "Data changed (probably a new order). Refreshed." };
  if (r.error) return { ok: false, error: r.error };
  return { ok: true, version: r.next.version };
}

async function updateOrderStatus(db, req) {
  const store0 = await db.get("store", { type: "json", consistency: "strong" });
  if (!isAdmin(store0, req.pass)) return { ok: false, error: "Wrong password!" };
  const key = ORDER_PREFIX + String(req.orderId);
  const entry = await db.getWithMetadata(key, { type: "json", consistency: "strong" });
  if (!entry) return { ok: false, error: "Order not found." };
  const order = entry.data;
  const nextStatus = String(req.status);
  const closed = nextStatus === "CANCELLED" || nextStatus === "RETURNED";
  const sign = closed && order.stockDeducted ? +1 : !closed && !order.stockDeducted ? -1 : 0;

  const applyStock = (sgn) => casUpdate(db, "store", (st) => {
    const next = JSON.parse(JSON.stringify(st));
    for (const it of order.items) {
      const v = findVariant(next, it);
      if (sgn < 0 && (!v || v.stock < it.qty)) return { error: "Insufficient stock for " + it.name };
      if (v) v.stock += sgn * it.qty;
    }
    next.version = (next.version || 0) + 1;
    return { next };
  });

  let products = store0.products, version = store0.version || 0;
  if (sign !== 0) {
    const r = await applyStock(sign);
    if (r.error) return { ok: false, error: r.error };
    products = r.next.products; version = r.next.version;
  }
  const updated = { ...order, status: nextStatus, stockDeducted: sign === +1 ? false : sign === -1 ? true : order.stockDeducted };
  const w = await db.setJSON(key, updated, { onlyIfMatch: entry.etag });
  if (!w.modified) {
    if (sign !== 0) await applyStock(-sign);
    return { ok: false, error: "This order was just changed. Please refresh and try again." };
  }
  return { ok: true, order: updated, products, version };
}

/* ---------- request handler (store injected so it can be tested) ---------- */
export async function handle(req, db) {
  try {
    if (req.method === "GET") {
      const store = await db.get("store", { type: "json", consistency: "strong" });
      if (!store) return json({ ok: true, empty: true });
      return json({ ok: true, settings: publicSettings(store.settings), products: publicProducts(store.products), version: store.version || 0 });
    }
    if (req.method !== "POST") return json({ ok: false, error: "Method not allowed" }, 405);
    const body = JSON.parse(await req.text());
    switch (body.action) {
      case "placeOrder": return json(await placeOrder(db, body));
      case "adminLoad": return json(await adminLoad(db, body));
      case "adminSave": return json(await adminSave(db, body));
      case "updateOrderStatus": return json(await updateOrderStatus(db, body));
      default: return json({ ok: false, error: "Unknown action" }, 400);
    }
  } catch (err) {
    console.error(err);
    return json({ ok: false, error: "Server error. Please try again." }, 500);
  }
}

export default async (req) => handle(req, getStore({ name: "shop", consistency: "strong" }));
