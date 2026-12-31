// Read-only public smoke test. No authentication, account sync, writes or secrets.
export async function checkHealth(base, fetcher = fetch) {
  const origin = new URL(base);
  if (origin.protocol !== "https:" || origin.username || origin.password || origin.search || origin.hash || origin.pathname !== "/") {
    throw new Error("HTTPS origin required (no path, credentials, query or fragment)");
  }
  const checks = [
    ["/api/health", async response => response.status === 200 && response.headers.get("cache-control")?.includes("no-store") && JSON.stringify(await response.json()) === '{"status":"ok","scope":"liveness"}'],
    ["/", async response => [302,303,307,308].includes(response.status) && response.headers.get("location") != null && new URL(response.headers.get("location"),origin).origin === origin.origin && new URL(response.headers.get("location"),origin).pathname === "/login"],
    ["/login", async response => response.status === 200],
    ["/api/portfolio", async response => response.status === 401 && response.headers.get("cache-control")?.includes("no-store") && Object.keys(await response.json()).join(",") === "error"],
    ["/api/connections", async response => response.status === 401 && response.headers.get("cache-control")?.includes("no-store") && Object.keys(await response.json()).join(",") === "error"],
  ];
  return Promise.all(checks.map(async ([path,validate]) => {
    const start=Date.now();
    try {
      const response = await fetcher(new URL(path,origin), {method:"GET", redirect:"manual", cache:"no-store", signal:AbortSignal.timeout(10_000)});
      const ok = Boolean(await validate(response));
      await response.body?.cancel().catch(()=>{});
      return {path, status:response.status, ok, elapsedMs: Date.now()-start};
    } catch {
      return {path, status:null, ok:false, elapsedMs:Date.now()-start};
    }
  }));
}

if (import.meta.url === new URL(process.argv[1], "file:").href) {
  const base = process.argv[2] ?? process.env.BLACKLEDGER_BASE_URL;
  if (!base) throw new Error("Usage: node scripts/healthcheck.mjs https://your-deployment.example/");
  const results = await checkHealth(base);
  console.log(JSON.stringify(results, null, 2));
  if (results.some(result => !result.ok)) process.exitCode=1;
}
