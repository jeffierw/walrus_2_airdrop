// Minimal Sui JSON-RPC helpers without external deps

/**
 * Normalize 0x-prefix and lowercase a Sui address.
 */
function normalizeAddress(addr) {
  if (!addr) return "";
  let a = String(addr).trim();
  if (a === "") return "";
  a = a.toLowerCase();
  if (!a.startsWith("0x")) a = "0x" + a;
  return a;
}

/**
 * Parse textarea addresses: one per line, ignore blanks/comments
 */
function parseAddresses(input) {
  return input
    .split(/\r?\n/g)
    .map((s) => s.trim())
    .filter((s) => s && !s.startsWith("#"))
    .map(normalizeAddress);
}

/**
 * Simple JSON-RPC POST
 */
async function rpcCall(rpcUrl, method, params) {
  const body = {
    jsonrpc: "2.0",
    id: Math.floor(Math.random() * 1e9),
    method,
    params,
  };
  const resp = await fetch(rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!resp.ok) {
    const txt = await resp.text();
    throw new Error(`RPC ${method} http ${resp.status}: ${txt}`);
  }
  const json = await resp.json();
  if (json.error) {
    throw new Error(`RPC ${method} error: ${JSON.stringify(json.error)}`);
  }
  return json.result;
}

/**
 * Try a list of RPC method names in order until one is supported.
 */
async function rpcFirstSupported(rpcUrl, methodCandidates, params) {
  let lastErr = null;
  for (const m of methodCandidates) {
    try {
      return await rpcCall(rpcUrl, m, params);
    } catch (err) {
      const msg = String(err?.message || "");
      if (msg.includes("Method not found") || msg.includes('code":-32601')) {
        lastErr = err;
        continue;
      }
      // other errors → method exists but call failed (e.g. not found), treat as supported
      throw err;
    }
  }
  throw lastErr || new Error("No supported RPC method");
}

/**
 * Get object by id with bcs and display and content.
 */
async function getObject(rpcUrl, objectId) {
  return rpcCall(rpcUrl, "sui_getObject", [
    objectId,
    {
      showType: true,
      showOwner: true,
      showContent: true,
      showBcs: true,
      showDisplay: true,
    },
  ]);
}

/**
 * Read a value from LinkedTable<address, u64> using dynamic field API.
 * Contract: recipients: LinkedTable<address, u64>
 * Use recipientsParentId = recipients.fields.id.id as the parent for dynamic fields.
 */
async function getRecipientAmount(rpcUrl, recipientsParentId, address) {
  // The key is address; in dynamic field API, need to provide type and value
  // type is `address`, per Move core
  const params = [
    {
      parentId: recipientsParentId,
      name: { type: "address", value: address },
    },
  ];
  try {
    const res = await rpcCall(rpcUrl, "sui_getDynamicFieldObject", params);
    // Expect value content to be a moveObject wrapping the entry containing value u64
    const data = res?.data;
    const content = data?.content;
    if (content?.dataType === "moveObject") {
      // Different frameworks encode linked_table entry as a struct with fields { key, value }
      const fields = content.fields || {};
      // Try common shapes
      if (
        typeof fields.value === "string" ||
        typeof fields.value === "number"
      ) {
        return BigInt(fields.value).toString();
      }
      if (fields.contents && typeof fields.contents.value !== "undefined") {
        return BigInt(fields.contents.value).toString();
      }
      if (typeof fields.amount !== "undefined") {
        return BigInt(fields.amount).toString();
      }
    }
    return "0";
  } catch (err) {
    // If not found, RPC returns error, which means no airdrop for this addr
    return "0";
  }
}

/**
 * Probe whether RPC supports sui_getDynamicFieldObject.
 */
async function probeSupportsGetDynamicFieldObject(rpcUrl, recipientsParentId) {
  const dummy = "0x0000000000000000000000000000000000000001";
  const params = [
    { parentId: recipientsParentId, name: { type: "address", value: dummy } },
  ];
  try {
    await rpcFirstSupported(
      rpcUrl,
      ["suix_getDynamicFieldObject", "sui_getDynamicFieldObject"],
      params
    );
    return true;
  } catch (err) {
    const msg = String(err?.message || "");
    if (msg.includes("Method not found") || msg.includes('code":-32601'))
      return false;
    return true;
  }
}

/**
 * List a page of dynamic fields under parent.
 */
async function getDynamicFieldsPage(rpcUrl, parentId, cursor, limit) {
  return rpcFirstSupported(
    rpcUrl,
    ["suix_getDynamicFields", "sui_getDynamicFields"],
    [parentId, cursor ?? null, limit]
  );
}

/**
 * Scan dynamic fields to find objectIds for a set of target addresses.
 * Returns a map: normalizedAddress -> dynamicFieldObjectId
 */
async function findDynamicFieldObjectIdsForAddresses(
  rpcUrl,
  parentId,
  targetAddresses
) {
  const targetSet = new Set(targetAddresses.map(normalizeAddress));
  const foundMap = new Map();
  let cursor = null;
  const pageLimit = 1000;
  let scanned = 0;
  while (true) {
    const res = await getDynamicFieldsPage(rpcUrl, parentId, cursor, pageLimit);
    const items = res?.data || [];
    for (const item of items) {
      const name = item?.name;
      const objId = item?.objectId;
      if (name && name.type === "address" && name.value && objId) {
        const addr = normalizeAddress(name.value);
        if (targetSet.has(addr) && !foundMap.has(addr)) {
          foundMap.set(addr, objId);
        }
      }
    }
    scanned += items.length;
    if (foundMap.size === targetSet.size) break;
    if (!res?.hasNextPage) break;
    cursor = res?.nextCursor || null;
  }
  return foundMap;
}

/**
 * Batch get objects.
 */
async function multiGetObjects(rpcUrl, objectIds) {
  if (objectIds.length === 0) return [];
  const options = {
    showType: true,
    showContent: true,
    showBcs: false,
    showOwner: false,
    showDisplay: false,
  };
  return rpcCall(rpcUrl, "sui_multiGetObjects", [objectIds, options]);
}

// ---------------- Local cache helpers ----------------
function cacheKey(objectId) {
  return `airdrop_cache_${objectId}`;
}

function readCache(objectId) {
  try {
    const raw = localStorage.getItem(cacheKey(objectId));
    if (!raw) return null;
    return JSON.parse(raw);
  } catch (_) {
    return null;
  }
}

function writeCache(objectId, cache) {
  try {
    localStorage.setItem(cacheKey(objectId), JSON.stringify(cache));
    return true;
  } catch (_) {
    return false;
  }
}

// Index (address -> dynamic field objectId) helpers
let GLOBAL_INDEX = null; // address -> objectId 映射（从 airdrop.json 加载）
async function loadIndexFromFile() {
  if (GLOBAL_INDEX) return GLOBAL_INDEX;
  // 兼容路径：优先绝对根，其次相对
  let resp = await fetch("/airdrop.json").catch(() => null);
  if (!resp || !resp.ok) {
    resp = await fetch("./airdrop.json");
  }
  if (!resp || !resp.ok) {
    throw new Error("无法加载 airdrop.json");
  }
  const json = await resp.json();
  GLOBAL_INDEX = json;
  return GLOBAL_INDEX;
}

// ---------------- WAL helpers ----------------
function parseWalFromU64(u64str) {
  try {
    const base = BigInt(u64str);
    const wal = base / 1000000000n; // 去掉 9 位
    return wal.toString();
  } catch (_) {
    return "0";
  }
}

function parseAmountFromContent(content) {
  // Prefer dynamic_field::Field<address, Node<address,u64>> shape
  const nested = content?.fields?.value?.fields?.value;
  if (typeof nested !== "undefined") {
    return parseWalFromU64(nested);
  }
  const fields = content?.fields || {};
  if (typeof fields.value === "string" || typeof fields.value === "number") {
    return parseWalFromU64(fields.value);
  }
  if (fields.contents && typeof fields.contents.value !== "undefined") {
    return parseWalFromU64(fields.contents.value);
  }
  if (typeof fields.amount !== "undefined") {
    return parseWalFromU64(fields.amount);
  }
  return "0";
}

// ---------- NS Token decimal helpers (6 decimals) ----------
function formatWithDecimals(u64str, decimals = 6) {
  const negative = String(u64str).startsWith("-");
  const s0 = negative ? String(u64str).slice(1) : String(u64str);
  const s = s0.replace(/^0+/, "") || "0";
  const pad = decimals;
  if (s.length <= pad) {
    const zeros = "0".repeat(pad - s.length);
    const out = `0.${zeros + s}`.replace(/\.$/, ".0");
    return negative ? "-" + out : out;
  }
  const intPart = s.slice(0, s.length - pad);
  const fracPart = s.slice(s.length - pad).replace(/0+$/, "");
  const out = fracPart.length > 0 ? `${intPart}.${fracPart}` : intPart;
  return negative ? "-" + out : out;
}

function parseDecimalToScaledInt(decStr, decimals = 6) {
  // decStr like "32.34" -> returns BigInt(32340000) when decimals=6
  const s = String(decStr).trim();
  if (!s) return 0n;
  const negative = s.startsWith("-");
  const body = negative ? s.slice(1) : s;
  const [iPart, fPartRaw = ""] = body.split(".");
  const fPart = fPartRaw.slice(0, decimals).padEnd(decimals, "0");
  const all = (iPart.replace(/^0+/, "") || "0") + fPart;
  const v = BigInt(all || "0");
  return negative ? -v : v;
}

async function fetchWalForObjectIds(rpcUrl, objectIds) {
  // Use sui_getObject per-id with concurrency
  const map = new Map();
  const concurrency = 16;
  let idx = 0;
  async function worker() {
    while (true) {
      const i = idx++;
      if (i >= objectIds.length) break;
      const oid = objectIds[i];
      try {
        const res = await getObject(rpcUrl, oid);
        const content = res?.data?.content;
        const wal = parseAmountFromContent(content);
        map.set(oid, wal);
      } catch (_) {
        map.set(oid, "0");
      }
    }
  }
  await Promise.all(Array.from({ length: concurrency }, worker));
  return map;
}

/**
 * Full sync: scan all dynamic fields under recipientsParentId and store address->amount map.
 */
async function syncAllRecipients(
  rpcUrl,
  objectId,
  recipientsParentId,
  expectedSize,
  onProgress
) {
  const BATCH = 200;
  let cursor = null;
  let processed = 0;
  const addressToObjectId = new Map();
  const addressToAmount = new Map();

  while (true) {
    const page = await getDynamicFieldsPage(
      rpcUrl,
      recipientsParentId,
      cursor,
      1000
    );
    const items = page?.data || [];
    const objIds = [];
    for (const it of items) {
      if (it?.name?.type === "address" && it?.name?.value && it?.objectId) {
        const addr = normalizeAddress(it.name.value);
        addressToObjectId.set(addr, it.objectId);
        objIds.push(it.objectId);
      }
    }
    // fetch values in batches
    for (let i = 0; i < objIds.length; i += BATCH) {
      const slice = objIds.slice(i, i + BATCH);
      const results = await multiGetObjects(rpcUrl, slice);
      for (const r of results) {
        const data = r?.data;
        const content = data?.content;
        const fields = content?.fields || {};
        let amount = "0";
        if (
          typeof fields.value === "string" ||
          typeof fields.value === "number"
        )
          amount = BigInt(fields.value).toString();
        else if (
          fields.contents &&
          typeof fields.contents.value !== "undefined"
        )
          amount = BigInt(fields.contents.value).toString();
        else if (typeof fields.amount !== "undefined")
          amount = BigInt(fields.amount).toString();
        // Need address for this objectId; find via reverse lookup cost O(1) if we carried mapping
        const objId = data?.objectId;
        if (objId) {
          // reverse find address by object id
          // We can scan the latest page's addressToObjectId entries
          for (const [addr, oid] of addressToObjectId.entries()) {
            if (oid === objId) {
              addressToAmount.set(addr, amount);
              break;
            }
          }
        }
      }
      processed += slice.length;
      if (onProgress) onProgress(processed, expectedSize);
    }
    cursor = page?.nextCursor || null;
    if (!page?.hasNextPage) break;
  }

  const data = Object.fromEntries(Array.from(addressToAmount.entries()));
  const cache = {
    meta: {
      poolId: objectId,
      parentId: recipientsParentId,
      expectedSize: Number(expectedSize || 0),
      savedAt: new Date().toISOString(),
      count: Object.keys(data).length,
    },
    data,
  };
  writeCache(objectId, cache);
  return cache;
}

/**
 * Full scan: build address -> dynamicField objectId index only, and download as JSON.
 * Also persist to localStorage under key `airdrop_index_<objectId>`.
 */
async function exportAddressToDynamicIdIndex(
  rpcUrl,
  objectId,
  recipientsParentId,
  expectedSize,
  onProgress
) {
  let cursor = null;
  let processed = 0;
  const index = {};
  while (true) {
    const page = await getDynamicFieldsPage(
      rpcUrl,
      recipientsParentId,
      cursor,
      1000
    );
    const items = page?.data || [];
    for (const it of items) {
      if (it?.name?.type === "address" && it?.name?.value && it?.objectId) {
        const addr = normalizeAddress(it.name.value);
        if (!(addr in index)) index[addr] = it.objectId;
      }
    }
    processed += items.length;
    if (onProgress) onProgress(processed, expectedSize);
    cursor = page?.nextCursor || null;
    if (!page?.hasNextPage) break;
  }
  try {
    localStorage.setItem(`airdrop_index_${objectId}`, JSON.stringify(index));
  } catch (_) {}
  const blob = new Blob([JSON.stringify(index, null, 2)], {
    type: "application/json",
  });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `airdrop_index_${objectId}.json`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
  return index;
}

function setStatus(text) {
  const el = document.getElementById("status");
  el.textContent = text || "";
}

function setSummary(text) {
  const el = document.getElementById("summary");
  el.textContent = text || "";
}

function clearTable() {
  const tbody = document.querySelector("#resultsTable tbody");
  while (tbody.firstChild) tbody.removeChild(tbody.firstChild);
}

function addRow(index, address, amount, status) {
  const tbody = document.querySelector("#resultsTable tbody");
  const tr = document.createElement("tr");
  const tdIdx = document.createElement("td");
  const tdAddr = document.createElement("td");
  const tdAmt = document.createElement("td");
  const tdStat = document.createElement("td");
  tdIdx.textContent = String(index);
  tdAddr.textContent = address;
  tdAmt.textContent = amount;
  const tag = document.createElement("span");
  tag.className =
    "tag " + (amount !== "0" ? "ok" : status === "error" ? "error" : "warn");
  tag.textContent =
    amount !== "0" ? "命中" : status === "error" ? "错误" : "未命中";
  tdStat.appendChild(tag);
  tr.appendChild(tdIdx);
  tr.appendChild(tdAddr);
  tr.appendChild(tdAmt);
  tr.appendChild(tdStat);
  tbody.appendChild(tr);
}

async function handleCheck() {
  const raw = document.getElementById("addresses").value;
  const inputAddresses = parseAddresses(raw);
  clearTable();
  setSummary("");

  if (inputAddresses.length === 0) {
    setStatus("请至少填入一个地址");
    return;
  }

  // 从本地 airdrop.json 载入 address -> tokenvalue 映射（字符串）
  setStatus("正在加载本地数据（airdrop.json）...");
  const data = await loadIndexFromFile();

  // 去重（保持首次出现顺序）
  const seen = new Set();
  const addresses = [];
  for (const a of inputAddresses) {
    const n = normalizeAddress(a);
    if (!seen.has(n)) {
      seen.add(n);
      addresses.push(n);
    }
  }

  setStatus(`查询中，共 ${addresses.length} 个唯一地址...`);

  let totalScaled = 0n; // 累加为 10^6 定点整数
  let hits = 0;
  for (let i = 0; i < addresses.length; i++) {
    const addr = addresses[i];
    const token = typeof data[addr] === "string" ? data[addr] : "0";
    addRow(i + 1, addr, token, "ok");
    if (token !== "0") {
      try {
        totalScaled += parseDecimalToScaledInt(token, 6);
        hits += 1;
      } catch (_) {}
    }
    setSummary(
      `命中 ${hits}/${addresses.length} · 合计 ${formatWithDecimals(totalScaled.toString(), 6)}`
    );
  }
  setStatus("完成");
}

// -------------- Extra UI actions: Sync/Export/Import --------------
async function handleSyncAll() {
  const objectId = document.getElementById("objectId").value.trim();
  const rpcUrl = document.getElementById("rpcUrl").value.trim();
  if (!objectId || !rpcUrl) {
    setStatus("请填写对象 ID 与 RPC URL");
    return;
  }
  setStatus("获取对象...");
  try {
    const obj = await getObject(rpcUrl, objectId);
    const parentId = obj?.data?.content?.fields?.recipients?.fields?.id?.id;
    const expectedSize = obj?.data?.content?.fields?.recipients?.fields?.size;
    if (!parentId) {
      setStatus("对象无 recipients LinkedTable");
      return;
    }
    const cache = await syncAllRecipients(
      rpcUrl,
      objectId,
      parentId,
      expectedSize,
      (done, total) => {
        setStatus(`同步中：${done}/${total ?? "?"} 条...`);
      }
    );
    // auto download JSON
    try {
      const blob = new Blob([JSON.stringify(cache, null, 2)], {
        type: "application/json",
      });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `airdrop_${objectId}.json`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
      setStatus("同步完成并已导出 JSON");
    } catch (_) {
      setStatus("同步完成");
    }
  } catch (e) {
    setStatus("同步失败：" + e.message);
  }
}

function handleExport() {
  const objectId = document.getElementById("objectId").value.trim();
  const cache = readCache(objectId);
  if (!cache) {
    setStatus("无本地缓存可导出");
    return;
  }
  const entries = Object.entries(cache.data);
  let csv = "address,amount\n";
  for (const [addr, amt] of entries) {
    csv += `${addr},${amt}\n`;
  }
  const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `airdrop_${objectId}.csv`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
  setStatus(`已导出 ${entries.length} 条`);
}

function handleExportJSON() {
  const objectId = document.getElementById("objectId").value.trim();
  const cache = readCache(objectId);
  if (!cache) {
    setStatus("无本地缓存可导出");
    return;
  }
  const blob = new Blob([JSON.stringify(cache, null, 2)], {
    type: "application/json",
  });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `airdrop_${objectId}.json`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
  setStatus(
    `已导出 JSON（${
      cache?.meta?.count ?? Object.keys(cache?.data || {}).length
    } 条）`
  );
}

// 已不需要导入功能（airdrop.json 内置）

function handleSample() {
  const el = document.getElementById("addresses");
  el.value = [
    "0x1111111111111111111111111111111111111111",
    "0x2222222222222222222222222222222222222222",
    "0x3333333333333333333333333333333333333333",
  ].join("\n");
}

function handleClear() {
  document.getElementById("addresses").value = "";
  clearTable();
  setSummary("");
  setStatus("");
}

function main() {
  document.getElementById("btnCheck").addEventListener("click", handleCheck);
  document.getElementById("btnSample").addEventListener("click", handleSample);
  document.getElementById("btnClear").addEventListener("click", handleClear);
}

document.addEventListener("DOMContentLoaded", main);
