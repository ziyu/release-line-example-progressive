const CONTROL_URL =
  "https://raw.githubusercontent.com/ziyu/release-line-example-progressive/control/traffic.json";

let cachedControl = null;

async function loadControl() {
  const now = Date.now();
  if (cachedControl && now - cachedControl.loadedAt < 1_000) {
    return cachedControl.value;
  }
  const response = await fetch(
    `${CONTROL_URL}?second=${Math.floor(now / 1_000)}`,
    {
      headers: { "User-Agent": "release-line-progressive-target" },
      cf: { cacheTtl: 0, cacheEverything: false },
    },
  );
  if (!response.ok) {
    throw new Error(`Control state unavailable (${response.status})`);
  }
  const value = await response.json();
  if (
    value?.schemaVersion !== 1 ||
    typeof value.baselineVersion !== "string" ||
    !Number.isInteger(value.candidatePercent)
  ) {
    throw new Error("Control state is invalid");
  }
  cachedControl = { loadedAt: now, value };
  return value;
}

export default {
  async fetch(request) {
    const url = new URL(request.url);
    try {
      const control = await loadControl();
      const stage = url.searchParams.get("stage") ?? "probe";
      if (control.failureStage === stage) {
        return Response.json(
          { ok: false, stage, reason: "injected-observation-failure" },
          { status: 503 },
        );
      }
      const bucketValue = Number(url.searchParams.get("bucket") ?? "0");
      const bucket = Number.isInteger(bucketValue)
        ? Math.max(0, Math.min(99, bucketValue))
        : 0;
      const preview = url.searchParams.get("mode") === "preview";
      const candidate = Boolean(
        control.candidateVersion &&
          (preview || bucket < control.candidatePercent),
      );
      const served = candidate ? "candidate" : "baseline";
      const version = candidate
        ? control.candidateVersion
        : control.baselineVersion;
      return Response.json(
        {
          ok: true,
          stage,
          served,
          version,
          bucket,
          candidatePercent: control.candidatePercent,
          candidateDigest: control.candidateDigest,
          updatedAt: control.updatedAt,
        },
        {
          headers: {
            "Cache-Control": "no-store",
            "X-Release-Line-Served": served,
            "X-Release-Line-Version": version,
          },
        },
      );
    } catch (error) {
      return Response.json(
        {
          ok: false,
          reason: error instanceof Error ? error.message : "target-error",
        },
        { status: 503 },
      );
    }
  },
};
