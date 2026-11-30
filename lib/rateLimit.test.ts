import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { createRateLimiter } from "./rateLimit";

const OPTS = { limit: 3, windowMs: 60_000 };

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("limiteur en mémoire (sans store partagé)", () => {
  it("autorise jusqu'à la limite puis bloque", async () => {
    const { rateLimit } = createRateLimiter();
    for (let i = 0; i < 3; i++) expect((await rateLimit("ip-1", OPTS)).allowed).toBe(true);
    expect((await rateLimit("ip-1", OPTS)).allowed).toBe(false);
  });

  it("décrémente `remaining` jusqu'à 0 sans jamais passer en négatif", async () => {
    const { rateLimit } = createRateLimiter();
    const remaining: number[] = [];
    for (let i = 0; i < 5; i++) remaining.push((await rateLimit("ip-1", OPTS)).remaining);
    expect(remaining).toEqual([2, 1, 0, 0, 0]);
  });

  it("isole les clés entre elles", async () => {
    const { rateLimit } = createRateLimiter();
    for (let i = 0; i < 4; i++) await rateLimit("ip-1", OPTS);
    expect((await rateLimit("ip-2", OPTS)).allowed).toBe(true);
  });

  it("réarme après l'expiration de la fenêtre", async () => {
    let t = 1_000_000;
    const { rateLimit } = createRateLimiter({ now: () => t });
    for (let i = 0; i < 4; i++) await rateLimit("ip-1", OPTS);
    expect((await rateLimit("ip-1", OPTS)).allowed).toBe(false);
    t += 60_001;
    expect((await rateLimit("ip-1", OPTS)).allowed).toBe(true);
  });

  it("ne prolonge pas la fenêtre à chaque tentative bloquée (resetAt fixe)", async () => {
    let t = 1_000_000;
    const { rateLimit } = createRateLimiter({ now: () => t });
    const first = await rateLimit("ip-1", OPTS);
    t += 30_000;
    for (let i = 0; i < 5; i++) await rateLimit("ip-1", OPTS);
    const later = await rateLimit("ip-1", OPTS);
    expect(later.resetAt).toBe(first.resetAt);
  });

  it("purge les compteurs expirés au-delà du seuil au lieu de grossir sans limite", async () => {
    let t = 1_000_000;
    const limiter = createRateLimiter({ now: () => t });
    for (let i = 0; i < 1100; i++) await limiter.rateLimit(`ip-${i}`, OPTS);
    expect(limiter._memorySize()).toBe(1100);
    t += 60_001;
    await limiter.rateLimit("ip-nouvelle", OPTS);
    expect(limiter._memorySize()).toBeLessThan(10);
  });

  it("n'appelle jamais le réseau sans store partagé configuré", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    await createRateLimiter().rateLimit("ip-1", OPTS);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("limiteur avec store partagé (Redis REST)", () => {
  const REDIS = { url: "https://redis.example.com", token: "secret-token" };
  const pipelineReply = (count: number, pttl: number) =>
    new Response(JSON.stringify([{ result: count }, { result: 1 }, { result: pttl }]), { status: 200 });

  it("envoie INCR + PEXPIRE NX + PTTL, authentifié, vers /pipeline", async () => {
    const fetchMock = vi.fn().mockResolvedValue(pipelineReply(1, 59_000));
    vi.stubGlobal("fetch", fetchMock);
    await createRateLimiter({ redis: REDIS }).rateLimit("checkout:1.2.3.4", OPTS);

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://redis.example.com/pipeline");
    expect(init.method).toBe("POST");
    expect(init.headers.Authorization).toBe("Bearer secret-token");
    expect(JSON.parse(init.body)).toEqual([
      ["INCR", "nuee:rl:checkout:1.2.3.4"],
      ["PEXPIRE", "nuee:rl:checkout:1.2.3.4", "60000", "NX"],
      ["PTTL", "nuee:rl:checkout:1.2.3.4"],
    ]);
  });

  it("tolère un slash final dans l'URL configurée", async () => {
    const fetchMock = vi.fn().mockResolvedValue(pipelineReply(1, 1000));
    vi.stubGlobal("fetch", fetchMock);
    await createRateLimiter({ redis: { ...REDIS, url: "https://redis.example.com/" } }).rateLimit("k", OPTS);
    expect(fetchMock.mock.calls[0][0]).toBe("https://redis.example.com/pipeline");
  });

  it("autorise sous la limite et bloque au-dessus, d'après le compteur PARTAGÉ", async () => {
    const limiter = createRateLimiter({ redis: REDIS });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(pipelineReply(3, 10_000)));
    expect((await limiter.rateLimit("k", OPTS)).allowed).toBe(true);
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(pipelineReply(4, 10_000)));
    const blocked = await limiter.rateLimit("k", OPTS);
    expect(blocked.allowed).toBe(false);
    expect(blocked.remaining).toBe(0);
  });

  it("dérive resetAt du TTL renvoyé par Redis", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(pipelineReply(1, 42_000)));
    const result = await createRateLimiter({ redis: REDIS, now: () => 5_000 }).rateLimit("k", OPTS);
    expect(result.resetAt).toBe(47_000);
  });

  it("utilise la fenêtre complète si Redis renvoie un TTL invalide (-1 : clé sans expiration)", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(pipelineReply(1, -1)));
    const result = await createRateLimiter({ redis: REDIS, now: () => 5_000 }).rateLimit("k", OPTS);
    expect(result.resetAt).toBe(65_000);
  });
});

describe("repli quand le store partagé est indisponible (la disponibilité prime)", () => {
  const REDIS = { url: "https://redis.example.com", token: "t" };

  beforeEach(() => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  it("se replie sur la mémoire locale si le réseau échoue — sans lever d'erreur", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("réseau coupé")));
    const { rateLimit } = createRateLimiter({ redis: REDIS });
    await expect(rateLimit("k", OPTS)).resolves.toMatchObject({ allowed: true });
  });

  it("continue d'appliquer la limite (par instance) pendant la panne", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("réseau coupé")));
    const { rateLimit } = createRateLimiter({ redis: REDIS });
    for (let i = 0; i < 3; i++) expect((await rateLimit("k", OPTS)).allowed).toBe(true);
    expect((await rateLimit("k", OPTS)).allowed).toBe(false);
  });

  it("se replie sur un statut HTTP d'erreur", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("nope", { status: 500 })));
    const { rateLimit } = createRateLimiter({ redis: REDIS });
    await expect(rateLimit("k", OPTS)).resolves.toMatchObject({ allowed: true });
  });

  it("se replie sur une réponse mal formée", async () => {
    for (const body of [JSON.stringify([{ error: "ERR" }]), JSON.stringify([{ result: "abc" }]), JSON.stringify([{ result: 0 }]), "[]"]) {
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(body, { status: 200 })));
      const { rateLimit } = createRateLimiter({ redis: REDIS });
      await expect(rateLimit("k", OPTS)).resolves.toMatchObject({ allowed: true });
    }
  });

  it("se replie sur un store lent (> 500 ms) en ANNULANT la requête", async () => {
    vi.useFakeTimers();
    vi.stubGlobal(
      "fetch",
      vi.fn((_u: string, init: RequestInit) =>
        new Promise((_res, reject) => {
          init.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
        })
      )
    );
    const { rateLimit } = createRateLimiter({ redis: REDIS });
    const pending = rateLimit("k", OPTS);
    await vi.advanceTimersByTimeAsync(501);
    await expect(pending).resolves.toMatchObject({ allowed: true });
  });

  it("n'inonde pas les logs : un seul avertissement par minute de panne", async () => {
    let t = 1_000_000;
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("coupé")));
    const { rateLimit } = createRateLimiter({ redis: REDIS, now: () => t });
    for (let i = 0; i < 20; i++) await rateLimit(`k-${i}`, OPTS);
    expect(console.warn).toHaveBeenCalledTimes(1);
    t += 61_000;
    await rateLimit("k-apres", OPTS);
    expect(console.warn).toHaveBeenCalledTimes(2);
  });

  it("ne met jamais le token dans le message d'avertissement", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("coupé")));
    await createRateLimiter({ redis: { url: "https://r.example.com", token: "SUPER-SECRET" } }).rateLimit("k", OPTS);
    expect(JSON.stringify((console.warn as unknown as ReturnType<typeof vi.fn>).mock.calls)).not.toContain("SUPER-SECRET");
  });
});
