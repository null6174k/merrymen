/**
 * CAN A MERRYMEN KERNEL ACCOUNT BE CREATED ON ELYSIUM?
 *
 * Elysium is Kinetiq's Arbitrum Orbit L2 (mainnet 99901, testnet 99801, gas in
 * HYPE). Scoping on 2026-11-27 found every contract merrymen's account layer
 * needs already deployed there at its canonical address — EntryPoint 0.7,
 * Kernel v3.3, the ECDSA validator and all three wall policies — but ZeroDev's
 * meta factory has NOT approved the Kernel factories on Elysium, so
 * `deployWithFactory` reverts NotApprovedFactory() (0xc88357cc). That is the
 * SDK's default deployment path. It is approved on 4663, HyperEVM and Arbitrum.
 *
 * QUESTIONS, asked of each chain:
 *   1. Which address does the SDK derive by default, and which factory does it
 *      put in the initCode? (createKernelAccount retries through the bare
 *      factory when getSenderAddress through the meta factory answers zero.)
 *   2. Is that the same address as through the meta factory, and as on 4663 for
 *      the same owner key? It should be: the Kernel factory is the CREATE2
 *      deployer either way, and nothing in the derivation names a chain.
 *   3. Will Pimlico validate a first operation (deploy + approve) through the
 *      meta factory, through the bare factory, and with the REAL merrymen wall
 *      (buildWallPolicies + WALL_POLICY_FLAG) enabled in the same operation?
 *   4. Does a grant serialised the way the browser does it come back through
 *      the worker's deserializeFlaggedPermissionAccount with the same address
 *      and the same factory?
 * Robinhood mainnet 4663 answers the same questions as the control.
 *
 * READ-ONLY BY DEFAULT. eth_call, eth_getCode and eth_estimateUserOperationGas
 * with a balance-only stateOverride (the object form probe.ts found Pimlico
 * honours). Keys are generated per run and never leave memory. Pimlico's PUBLIC
 * endpoint is used, so no API key is involved.
 *
 * THE WALL'S TARGETS ARE ROBINHOOD ADDRESSES (USDG, SwapRouter02 on 4663). On
 * Elysium they have no code, and a call to a codeless address succeeds, so this
 * exercises the account, the enable and the policy contracts — not Elysium
 * venues, which no wall can name yet.
 *
 * --send (Elysium TESTNET only) broadcasts the real first operation — deploy +
 * wall enable + approve, signed by the session key through the worker's own
 * deserialised account — and then one steady-state operation. It needs testnet
 * HYPE in the account and keys that survive between runs, so SPIKE_KEY_FILE
 * must name a file OUTSIDE this repository. It is created with fresh throwaway
 * keys on first run; the script prints the address to fund and stops until it
 * is funded. Never point it at a real key.
 *
 * Run: npx tsx spikes/elysium-accounts/accounts.ts
 *      SPIKE_KEY_FILE=<path outside the repo> npx tsx spikes/elysium-accounts/accounts.ts --send
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve, sep } from "node:path";
import {
  concat,
  createPublicClient,
  decodeErrorResult,
  decodeFunctionData,
  defineChain,
  encodeFunctionData,
  erc20Abi,
  formatEther,
  http,
  parseAbi,
  parseEther,
  type Address,
  type Chain,
  type Hex,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { getEntryPoint, KERNEL_V3_3, KernelVersionToAddressesMap } from "@zerodev/sdk/constants";
import { createKernelAccount, createKernelAccountClient } from "@zerodev/sdk";
import { signerToEcdsaValidator } from "@zerodev/ecdsa-validator";
import { serializePermissionAccount, toPermissionValidator } from "@zerodev/permissions";
import { toECDSASigner } from "@zerodev/permissions/signers";
import { buildWallPolicies, CASH, UNISWAP, WALL_POLICY_FLAG } from "../../packages/core/src/index";
import { deserializeFlaggedPermissionAccount } from "../../worker/src/session-account";
import { userOpGasConfig } from "../../worker/src/gas";

type Net = { id: number; name: string; rpc: string; native: string; testnet: boolean };

const NETS: Net[] = [
  { id: 99801, name: "Elysium testnet", rpc: "https://testnet-rpc.elysium.kinetiq.xyz", native: "HYPE", testnet: true },
  { id: 99901, name: "Elysium mainnet", rpc: "https://rpc.elysium.kinetiq.xyz", native: "HYPE", testnet: false },
  { id: 4663, name: "Robinhood mainnet (control)", rpc: "https://rpc.mainnet.chain.robinhood.com", native: "ETH", testnet: false },
];

const pimlicoPublic = (chainId: number) => `https://public.pimlico.io/v2/${chainId}/rpc`;

const KERNEL = KernelVersionToAddressesMap[KERNEL_V3_3];
const FACTORY = KERNEL.factoryAddress;
const META = KERNEL.metaFactoryAddress as Address;
const ENTRYPOINT = getEntryPoint("0.7");

/** The caps the other spikes use, so gas figures stay comparable with spikes/first-op-gas. */
const CAPS = { perTradeUsdg: 50, dailyUsdg: 500, expiryDays: 14, maxDrawdownPct: 10, maxOpsPerDay: 48 };

const FACTORY_ABI = parseAbi(["function createAccount(bytes data, bytes32 salt) payable returns (address)"]);
const META_ABI = parseAbi([
  "function deployWithFactory(address factory, bytes createData, bytes32 salt) payable returns (address)",
  "function approved(address factory) view returns (bool)",
]);
const EP_ABI = parseAbi(["function getSenderAddress(bytes initCode)", "error SenderAddressResult(address sender)"]);

type RpcReply = { result?: unknown; error?: { code?: unknown; message?: string; data?: unknown } };
type FactoryArgs = { factory: Address; factoryData: Hex };
type Gas = { verificationGasLimit: bigint; callGasLimit: bigint; preVerificationGas: bigint };
type Fees = { maxFeePerGas: bigint; maxPriorityFeePerGas: bigint };

const hex = (n: bigint) => `0x${n.toString(16)}` as Hex;
const gwei = (n: bigint) => `${(Number(n) / 1e9).toFixed(4)} gwei`;
const same = (a?: string, b?: string) => !!a && !!b && a.toLowerCase() === b.toLowerCase();
const factoryName = (f?: string) => (same(f, FACTORY) ? "DIRECT Kernel factory" : same(f, META) ? "META factory" : String(f));
const msg = (e: unknown) => (e instanceof Error ? e.message : String(e)).split("\n")[0]!.slice(0, 300);

async function rpc(url: string, method: string, params: unknown[]): Promise<RpcReply> {
  for (let attempt = 0; ; attempt++) {
    const r = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    if (r.status === 429 && attempt < 4) {
      await new Promise((done) => setTimeout(done, 1500 * (attempt + 1)));
      continue;
    }
    const text = await r.text();
    try {
      return JSON.parse(text) as RpcReply;
    } catch {
      return { error: { message: `HTTP ${r.status}: ${text.slice(0, 120)}` } };
    }
  }
}

function errText(e: unknown): string {
  const o = e as { message?: string; data?: unknown; code?: unknown } | null;
  const data = typeof o?.data === "string" ? o.data : o?.data ? JSON.stringify(o.data) : "";
  return [o?.code !== undefined ? `code ${String(o.code)}` : "", o?.message ?? "", data].filter(Boolean).join(" · ").slice(0, 400);
}

function chainOf(n: Net): Chain {
  return defineChain({
    id: n.id,
    name: n.name,
    nativeCurrency: { name: n.native, symbol: n.native, decimals: 18 },
    rpcUrls: { default: { http: [n.rpc] } },
    testnet: n.testnet,
  });
}

/** Both initCodes for one account, whichever the SDK chose: same createData, same salt. */
function bothInitCodes(fa: { factory?: Address; factoryData?: Hex }): { meta: FactoryArgs; direct: FactoryArgs } {
  if (!fa.factory || !fa.factoryData) throw new Error("account has no factory args");
  let data: Hex;
  let salt: Hex;
  if (same(fa.factory, FACTORY)) {
    const d = decodeFunctionData({ abi: FACTORY_ABI, data: fa.factoryData });
    [data, salt] = d.args as unknown as [Hex, Hex];
  } else if (same(fa.factory, META)) {
    const d = decodeFunctionData({ abi: META_ABI, data: fa.factoryData });
    if (d.functionName !== "deployWithFactory") throw new Error(`unexpected meta call ${d.functionName}`);
    [, data, salt] = d.args as unknown as [Address, Hex, Hex];
  } else {
    throw new Error(`unknown factory ${fa.factory}`);
  }
  return {
    meta: { factory: META, factoryData: encodeFunctionData({ abi: META_ABI, functionName: "deployWithFactory", args: [FACTORY, data, salt] }) },
    direct: { factory: FACTORY, factoryData: encodeFunctionData({ abi: FACTORY_ABI, functionName: "createAccount", args: [data, salt] }) },
  };
}

/** What the EntryPoint says this initCode deploys (SenderAddressResult), or why it would not say. */
async function senderOf(n: Net, fa: FactoryArgs): Promise<string> {
  const data = encodeFunctionData({ abi: EP_ABI, functionName: "getSenderAddress", args: [concat([fa.factory, fa.factoryData])] });
  const r = await rpc(n.rpc, "eth_call", [{ to: ENTRYPOINT.address, data }, "latest"]);
  const revert = r.error?.data;
  if (typeof revert === "string" && revert.startsWith("0x")) {
    try {
      const d = decodeErrorResult({ abi: EP_ABI, data: revert as Hex });
      return String(d.args[0]);
    } catch {
      return `undecodable revert ${revert.slice(0, 18)}`;
    }
  }
  return `no revert data (${errText(r.error ?? r.result)})`;
}

async function metaApproval(n: Net): Promise<string> {
  const data = encodeFunctionData({ abi: META_ABI, functionName: "approved", args: [FACTORY] });
  const r = await rpc(n.rpc, "eth_call", [{ to: META, data }, "latest"]);
  if (typeof r.result !== "string") return `UNREAD (${errText(r.error)})`;
  return BigInt(r.result) === 1n ? "approved" : "NOT approved";
}

async function pimlicoFees(n: Net): Promise<Fees> {
  const r = await rpc(pimlicoPublic(n.id), "pimlico_getUserOperationGasPrice", []);
  const s = (r.result as { standard?: { maxFeePerGas: string; maxPriorityFeePerGas: string } } | undefined)?.standard;
  if (!s) throw new Error(`Pimlico gave no gas price on ${n.id}: ${errText(r.error)}`);
  return { maxFeePerGas: BigInt(s.maxFeePerGas), maxPriorityFeePerGas: BigInt(s.maxPriorityFeePerGas) };
}

type Kernel = Awaited<ReturnType<typeof createKernelAccount>>;
type Call = { to: Address; value: bigint; data: Hex };

/** A first operation for estimation, exactly as probe.ts builds one, with the initCode chosen by the caller. */
async function opFor(account: Kernel, calls: Call[], fees: Fees, fa: FactoryArgs) {
  const sender = account.address;
  const callData = await account.encodeCalls(calls);
  const nonce = await account.getNonce();
  const signature = await account.getStubSignature({
    sender, nonce, callData,
    callGasLimit: 0n, verificationGasLimit: 0n, preVerificationGas: 0n,
    maxFeePerGas: 0n, maxPriorityFeePerGas: 0n, signature: "0x", ...fa,
  } as never);
  return {
    sender, nonce: hex(nonce), factory: fa.factory, factoryData: fa.factoryData, callData,
    maxFeePerGas: hex(fees.maxFeePerGas), maxPriorityFeePerGas: hex(fees.maxPriorityFeePerGas), signature,
  };
}

async function estimate(n: Net, op: Awaited<ReturnType<typeof opFor>>, label: string): Promise<Gas | null> {
  // Balance that exists only inside this simulation — see executor.ts for why
  // an estimate without one is AA21 whatever the operation.
  const override = { [op.sender]: { balance: hex(parseEther("1")) } };
  const r = await rpc(pimlicoPublic(n.id), "eth_estimateUserOperationGas", [op, ENTRYPOINT.address, override]);
  const o = r.result as Record<string, string> | undefined;
  if (r.error || !o) {
    console.log(`  ${label.padEnd(46)} REFUSED  ${errText(r.error)}`);
    return null;
  }
  const g = {
    verificationGasLimit: BigInt(o.verificationGasLimit ?? 0),
    callGasLimit: BigInt(o.callGasLimit ?? 0),
    preVerificationGas: BigInt(o.preVerificationGas ?? 0),
  };
  const total = g.verificationGasLimit + g.callGasLimit + g.preVerificationGas;
  console.log(`  ${label.padEnd(46)} OK       verif ${g.verificationGasLimit} · call ${g.callGasLimit} · preVerif ${g.preVerificationGas} · total ${total}`);
  return g;
}

const approveCall: Call = {
  to: CASH.USDG as Address,
  value: 0n,
  data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [UNISWAP.swapRouter02 as Address, 5_000_000n] }),
};

type Built = Awaited<ReturnType<typeof build>>;

/** The sudo-only account, the walled account and the worker's view of the grant, for one chain. */
async function build(n: Net, keys: { owner: Hex; session: Hex }) {
  const chain = chainOf(n);
  const publicClient = createPublicClient({ chain, transport: http(n.rpc) });
  const owner = privateKeyToAccount(keys.owner);
  const ecdsa = await signerToEcdsaValidator(publicClient, { signer: owner, entryPoint: ENTRYPOINT, kernelVersion: KERNEL_V3_3 });
  const sudo = await createKernelAccount(publicClient, { entryPoint: ENTRYPOINT, kernelVersion: KERNEL_V3_3, plugins: { sudo: ecdsa } });

  const signer = await toECDSASigner({ signer: privateKeyToAccount(keys.session) });
  const { policies } = buildWallPolicies({ caps: CAPS, smartAccount: sudo.address });
  const permission = await toPermissionValidator(publicClient, {
    entryPoint: ENTRYPOINT, kernelVersion: KERNEL_V3_3, signer, policies, flag: WALL_POLICY_FLAG,
  });
  const walled = await createKernelAccount(publicClient, {
    entryPoint: ENTRYPOINT, kernelVersion: KERNEL_V3_3, plugins: { sudo: ecdsa, regular: permission },
  });

  // The browser's half: serialise with the owner's enable signature (the SDK
  // signs it with the sudo validator when none is passed). The worker's half:
  // its own deserialiser, which re-derives the address from the grant's initCode.
  const serialized = await serializePermissionAccount(walled as never, keys.session);
  let unverified: string | null = null;
  const worker = await deserializeFlaggedPermissionAccount(
    publicClient as never, ENTRYPOINT as never, KERNEL_V3_3, serialized, WALL_POLICY_FLAG,
    (why) => { unverified = why; },
  );
  return { chain, publicClient, sudo, walled, worker, unverified: unverified as string | null };
}

async function check(n: Net, keys: { owner: Hex; session: Hex }): Promise<{ address: Address } | null> {
  console.log(`\n══ ${n.name} · chain ${n.id} ══════════════════════════════════════`);
  const probe = createPublicClient({ chain: chainOf(n), transport: http(n.rpc) });
  const remote = await probe.getChainId().catch(() => null);
  if (remote !== n.id) {
    console.log(`  RPC answered chain ${remote} — skipped`);
    return null;
  }
  console.log(`  meta factory → Kernel v3.3 factory: ${await metaApproval(n)}`);

  const b: Built = await build(n, keys);
  const sudoArgs = await b.sudo.getFactoryArgs();
  const ic = bothInitCodes(sudoArgs);
  console.log(`  SDK default derivation        ${b.sudo.address}  initCode → ${factoryName(sudoArgs.factory)}`);
  console.log(`  EntryPoint, META initCode     ${await senderOf(n, ic.meta)}`);
  console.log(`  EntryPoint, DIRECT initCode   ${await senderOf(n, ic.direct)}`);
  console.log(`  wall moves the address?       ${same(b.walled.address, b.sudo.address) ? "no" : `YES → ${b.walled.address}`}`);
  const wf = await b.worker.getFactoryArgs();
  console.log(
    `  grant round trip (worker)     ${same(b.worker.address, b.walled.address) ? "same address" : `DIFFERENT ${b.worker.address}`}` +
      ` · initCode → ${factoryName(wf.factory)} · ${b.unverified ? `UNVERIFIED: ${b.unverified}` : "re-derivation verified"}`,
  );

  const fees = await pimlicoFees(n);
  console.log(`  Pimlico standard fee          ${gwei(fees.maxFeePerGas)} (${n.native})`);
  const wic = bothInitCodes(await b.walled.getFactoryArgs());
  await estimate(n, await opFor(b.sudo, [approveCall], fees, ic.meta), "A. sudo deploy + approve · META");
  await estimate(n, await opFor(b.sudo, [approveCall], fees, ic.direct), "B. sudo deploy + approve · DIRECT");
  await estimate(n, await opFor(b.walled, [approveCall], fees, wic.meta), "C. wall first op (deploy+enable+approve) · META");
  await estimate(n, await opFor(b.walled, [approveCall], fees, wic.direct), "D. wall first op (deploy+enable+approve) · DIRECT");
  return { address: b.sudo.address };
}

function loadKeys(): { owner: Hex; session: Hex } {
  const file = process.env.SPIKE_KEY_FILE;
  if (!file) throw new Error("--send needs SPIKE_KEY_FILE (a path outside the repository)");
  const path = resolve(file);
  if (path.startsWith(resolve(process.cwd()) + sep)) throw new Error("SPIKE_KEY_FILE must be outside the repository");
  if (!existsSync(path)) {
    writeFileSync(path, JSON.stringify({ note: "THROWAWAY Elysium testnet spike keys", owner: generatePrivateKey(), session: generatePrivateKey() }), { mode: 0o600 });
    console.log(`created throwaway keys in ${path}`);
  }
  const k = JSON.parse(readFileSync(path, "utf8")) as { owner: Hex; session: Hex };
  return { owner: k.owner, session: k.session };
}

async function sendOnTestnet(keys: { owner: Hex; session: Hex }) {
  const n = NETS[0]!;
  console.log(`\n══ --send on ${n.name} · chain ${n.id} ══════════════════════════`);
  const b = await build(n, keys);
  const account = b.worker;
  const balance = await b.publicClient.getBalance({ address: account.address });
  const code = await b.publicClient.getCode({ address: account.address });
  console.log(`  account ${account.address} · ${formatEther(balance)} ${n.native} · ${code && code !== "0x" ? "deployed" : "not deployed"}`);

  const bundlerUrl = pimlicoPublic(n.id);
  const client = createKernelAccountClient({
    account: account as never,
    chain: b.chain,
    bundlerTransport: http(bundlerUrl),
    client: b.publicClient,
    userOperation: userOpGasConfig(b.publicClient as never, bundlerUrl),
  });

  for (const label of ["first op: deploy + wall enable + approve", "steady state: approve again"]) {
    const fees = await pimlicoFees(n);
    const callData = await account.encodeCalls([approveCall]);
    const nonce = await account.getNonce();
    // Estimate the way the executor does — with a simulation-only balance —
    // then sign explicit limits so the SDK never estimates without one.
    const g = (await client.estimateUserOperationGas({
      callData, nonce, stateOverride: [{ address: account.address, balance: parseEther("1") }],
    } as never)) as Gas;
    const gas = {
      verificationGasLimit: (g.verificationGasLimit * 13n) / 10n,
      callGasLimit: (g.callGasLimit * 13n) / 10n,
      preVerificationGas: (g.preVerificationGas * 12n) / 10n,
    };
    const need = (gas.verificationGasLimit + gas.callGasLimit + gas.preVerificationGas) * fees.maxFeePerGas;
    const have = await b.publicClient.getBalance({ address: account.address });
    if (have < need) {
      console.log(`  ${label}: needs a prefund of ${formatEther(need)} ${n.native}, account holds ${formatEther(have)}.`);
      console.log(`  FUND ${account.address} on ${n.name} (faucet: https://elysium.kinetiq.xyz/testnet-faucet), then re-run with --send.`);
      return;
    }
    const hash = await client.sendUserOperation({ callData, nonce, ...gas, ...fees } as never);
    console.log(`  ${label}: userOpHash ${hash}`);
    const receipt = await client.waitForUserOperationReceipt({ hash, timeout: 180_000 });
    console.log(
      `    → success ${receipt.success} · tx ${receipt.receipt.transactionHash} · gas used ${receipt.actualGasUsed}` +
        ` · cost ${formatEther(receipt.actualGasCost)} ${n.native}`,
    );
    if (!receipt.success) return;
  }
  const after = await b.publicClient.getCode({ address: account.address });
  console.log(`  account code after: ${after ? after.length / 2 - 1 : 0} bytes`);
}

async function main() {
  const send = process.argv.includes("--send");
  const keys = send ? loadKeys() : { owner: generatePrivateKey(), session: generatePrivateKey() };
  const seen: { n: Net; address: Address }[] = [];
  for (const n of NETS) {
    try {
      const r = await check(n, keys);
      if (r) seen.push({ n, address: r.address });
    } catch (e) {
      console.log(`  FAILED: ${msg(e)}`);
    }
  }
  console.log(`\n══ same owner key, every chain ══════════════════════════════════`);
  for (const s of seen) console.log(`  ${s.n.name.padEnd(28)} ${s.address}`);
  const distinct = new Set(seen.map((s) => s.address.toLowerCase())).size;
  console.log(`  ${distinct === 1 ? "ONE address on every chain" : `${distinct} different addresses`}`);
  if (send) await sendOnTestnet(keys);
}

main().catch((e) => {
  console.error("spike failed:", msg(e));
  process.exit(1);
});
