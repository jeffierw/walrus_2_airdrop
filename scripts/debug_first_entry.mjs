// Debug script: 查询 LinkedTable 第一个对象的详细内容
// Usage: node scripts/debug_first_entry.mjs [POOL_ID] [RPC_URL]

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

async function getFirstNEntries(client, parentId, n = 3) {
  // 取前 n 个条目
  const page = await client.getDynamicFields({
    parentId,
    cursor: null,
    limit: n,
  });

  if (!page.data || page.data.length === 0) {
    throw new Error("LinkedTable 为空");
  }

  const total = Math.min(n, page.data.length);
  for (let i = 0; i < total; i++) {
    const item = page.data[i];
    const name = item.name;

    if (name?.type !== "address" || !name?.value || !item.objectId) {
      console.log(`第 ${i + 1} 个条目不是 address 类型，跳过`);
      continue;
    }

    const address = normalizeAddress(String(name.value));
    const objectId = item.objectId;

    console.log("\n====================================================");
    console.log(`=== 第 ${i + 1} 个条目信息 ===`);
    console.log("Address:", address);
    console.log("ObjectId:", objectId);

    // 获取对象详细内容
    const obj = await client.getObject({
      id: objectId,
      options: { showContent: true, showType: true, showBcs: true },
    });

    console.log("\n=== 对象完整内容 ===");
    console.log(JSON.stringify(obj, null, 2));

    const content = obj?.data?.content;
    if (!content) {
      console.log("❌ 对象无 content");
      continue;
    }

    console.log("\n=== content.fields 详情 ===");
    console.log(JSON.stringify(content.fields, null, 2));

    // 尝试解析 vector<u64>
    console.log("\n=== 解析 vector<u64> ===");
    const vec = parseVectorU64FromContent(content);
    console.log("解析出的 vector:", vec);
    console.log("vector 长度:", vec.length);

    if (vec.length > 0) {
      const sum = sumVectorU64(vec);
      console.log("求和结果:", sum);
    } else {
      console.log("❌ 未找到 vector<u64> 数据");

      // 尝试其他可能的字段路径
      console.log("\n=== 尝试其他字段路径 ===");
      const f = content.fields;
      console.log("f.value:", f.value);
      console.log("f.values:", f.values);
      console.log("f.contents:", f.contents);
      console.log("f.data:", f.data);
      console.log("f.amount:", f.amount);
      console.log("f.balance:", f.balance);

      // 递归查找数组
      function findArrays(obj, path = "") {
        if (Array.isArray(obj)) {
          console.log(`发现数组 ${path}:`, obj);
        } else if (obj && typeof obj === "object") {
          for (const [key, val] of Object.entries(obj)) {
            findArrays(val, path ? `${path}.${key}` : key);
          }
        }
      }

      console.log("\n=== 递归查找所有数组 ===");
      findArrays(content.fields);
    }
  }
}

async function main() {
  const POOL_ID =
    process.argv[2] ||
    "0x1f0211b6d311413c95662d02645d575f9209a1df1972fe8b632250ffd7c9f01b";
  const RPC_URL = process.argv[3] || getFullnodeUrl("mainnet");
  const client = new SuiClient({ url: RPC_URL });

  console.log("获取 LinkedTable 元数据...");
  const { parentId, size } = await getRecipientsMeta(client, POOL_ID);
  console.log(`parentId: ${parentId}`);
  console.log(`size: ${size}`);

  console.log("\n获取前 3 个条目...");
  await getFirstNEntries(client, parentId, 3);
}

main().catch((e) => {
  console.error("❌ 错误:", e);
  process.exit(1);
});
