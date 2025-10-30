// Generate airdrop.json for NS Token from LinkedTable<address, vector<u64>>
// Usage: node scripts/generate_ns_airdrop.mjs [POOL_ID] [RPC_URL]

import { writeFile } from "node:fs/promises";
import { SuiClient, getFullnodeUrl } from "@mysten/sui/client";

function normalizeAddress(addr) {
  if (!addr) return "";
  let a = String(addr).trim().toLowerCase();
  if (!a.startsWith("0x")) a = "0x" + a;
  return a;
}

function parseVectorU64FromContent(content) {
  const f = content?.fields ?? {};
  const arr = Array.isArray(f.value)
    ? f.value
    : Array.isArray(f.values)
    ? f.values
    : Array.isArray(f.contents?.value)
    ? f.contents.value
    : [];
  return arr.map((x) => BigInt(x).toString());
}

function sumVectorU64(vec) {
  return vec.reduce((acc, x) => acc + BigInt(x), 0n).toString();
}

function formatWithDecimals(u64str, decimals = 6) {
  // 将无小数的整数字符串按 decimals 转为十进制字符串
  // 例如: "32340000", 6 -> "32.34"
  const negative = u64str.startsWith("-");
  const s = negative ? u64str.slice(1) : u64str;
  const pad = decimals;
  if (s.length <= pad) {
    const zeros = "0".repeat(pad - s.length);
    const frac = (zeros + s).replace(/0+$/, "");
    const out = `0.${zeros + s}`.replace(/\.$/, ".0");
    // 不裁剪尾部 0，保留原始小数精度；但可按需去除多余 0
    return negative ? "-" + out : out;
  }
  const intPart = s.slice(0, s.length - pad);
  const fracPart = s.slice(s.length - pad).replace(/0+$/, "");
  const out = fracPart.length > 0 ? `${intPart}.${fracPart}` : intPart;
  return negative ? "-" + out : out;
}

async function getRecipientsMeta(client, poolId) {
  const { data } = await client.getObject({
    id: poolId,
    options: { showContent: true },
  });
  const recip = data?.content?.fields?.recipients?.fields;
  const parentId = recip?.id?.id;
  const size = Number(recip?.size || 0);
  if (!parentId) throw new Error("未找到 recipients LinkedTable");
  return { parentId, size };
}

async function listAllAddressToObjectId(client, parentId, expectedSize = 0) {
  const map = new Map();
  let cursor = null;
  let scanned = 0;
  let pageNo = 0;
  do {
    pageNo += 1;
    const page = await client.getDynamicFields({
      parentId,
      cursor,
      limit: 1000,
    });
    for (const item of page.data) {
      const name = item.name;
      if (name?.type === "address" && name?.value && item.objectId) {
        map.set(normalizeAddress(String(name.value)), item.objectId);
      }
    }
    scanned += page.data.length;
    const pct =
      expectedSize > 0 ? ((scanned / expectedSize) * 100).toFixed(2) : "?";
    console.log(
      `扫描动态字段 第${pageNo}页：累计 ${scanned}${
        expectedSize ? "/" + expectedSize : ""
      } (${pct}%)`
    );
    cursor = page.hasNextPage ? page.nextCursor ?? null : null;
  } while (cursor);
  return map;
}

async function fetchTokenValues(client, addressToObjId) {
  const result = new Map();
  const ids = Array.from(addressToObjId.values());
  // Sui multiGetObjects 限制：单次最多 50
  const BATCH = 50;
  const totalBatches = Math.ceil(ids.length / BATCH) || 1;
  for (let i = 0; i < ids.length; i += BATCH) {
    const slice = ids.slice(i, i + BATCH);
    const objs = await client.multiGetObjects({
      ids: slice,
      options: { showContent: true },
    });
    for (const obj of objs) {
      const content = obj?.data?.content;
      if (!content) continue;
      const fields = content?.fields;
      const keyAddr = fields?.name
        ? normalizeAddress(String(fields.name))
        : null;
      const vec0 = fields?.value?.fields?.value;
      let tokenRaw = "0";
      if (Array.isArray(vec0) && vec0.length > 0) {
        tokenRaw = BigInt(vec0[0]).toString();
      } else {
        // 回退到通用解析（不期望用到）
        const vec = parseVectorU64FromContent(content);
        tokenRaw = vec[0] ? BigInt(vec[0]).toString() : "0";
      }
      const tokenFormatted = formatWithDecimals(tokenRaw, 6);
      if (keyAddr) result.set(keyAddr, tokenFormatted);
    }
    const batchIndex = Math.floor(i / BATCH) + 1;
    const done = Math.min(i + BATCH, ids.length);
    const pct =
      ids.length > 0 ? ((done / ids.length) * 100).toFixed(2) : "100.00";
    console.log(
      `对象内容拉取 批次 ${batchIndex}/${totalBatches}：累计 ${done}/${ids.length} (${pct}%)`
    );
  }
  return result;
}

async function main() {
  const POOL_ID =
    process.argv[2] ||
    "0x1f0211b6d311413c95662d02645d575f9209a1df1972fe8b632250ffd7c9f01b";
  const RPC_URL = process.argv[3] || getFullnodeUrl("mainnet");
  const client = new SuiClient({ url: RPC_URL });

  const t0 = Date.now();
  console.log("获取对象与元数据...");
  const { parentId, size } = await getRecipientsMeta(client, POOL_ID);
  console.log(`LinkedTable parentId=${parentId} · 预计 size=${size}`);
  console.log("扫描动态字段...");
  const addrToObj = await listAllAddressToObjectId(client, parentId, size);
  console.log(`扫描完成，地址数：${addrToObj.size}`);
  console.log("批量拉取并聚合...");
  const addrToToken = await fetchTokenValues(client, addrToObj);

  const json = Object.fromEntries(Array.from(addrToToken.entries()));
  await writeFile("airdrop.json", JSON.stringify(json));
  const t1 = Date.now();
  console.log(
    `已生成 airdrop.json（${Object.keys(json).length} 条），耗时 ${
      (t1 - t0) / 1000
    }s`
  );
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
