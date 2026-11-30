import { fetchWithTimeout } from "@/lib/withTimeout";

export type RateLimitOptions = { limit: number; windowMs: number };
export type RateLimitResult = { allowed: boolean; remaining: number; resetAt: number };
export type RedisConfig = { url: string; token: string };

type Bucket = { count: number; resetAt: number };

const KEY_PREFIX = "nuee:rl:";
const REDIS_TIMEOUT_MS = 500;
const PRUNE_THRESHOLD = 1000;
const WARN_INTERVAL_MS = 60_000;

function toResult(count: number, limit: number, resetAt: number): RateLimitResult {
  return { allowed: count <= limit, remaining: Math.max(0, limit - count), resetAt };
}

/**
 * Limiteur de débit à fenêtre fixe.
 *
 * - Sans `redis` : compteurs en mémoire, PAR INSTANCE. Avec N instances
 *   derrière un load balancer, la limite effective est N× celle déclarée
 *   (le plafond de la connexion admin à 8 tentatives devient 8×N).
 * - Avec `redis` (API REST Upstash) : compteurs partagés entre instances.
 *   Si le store partagé est injoignable, lent (> 500 ms) ou répond de façon
 *   invalide, on se replie sur la mémoire locale : la limite redevient par
 *   instance mais le trafic n'est jamais bloqué ni la requête en erreur —
 *   la disponibilité prime sur l'exactitude de la limite.
 */
export function createRateLimiter(config: { redis?: RedisConfig; now?: () => number } = {}) {
  const now = config.now ?? Date.now;
  const redis = config.redis
    ? { url: config.redis.url.replace(/\/+$/, ""), token: config.redis.token }
    : undefined;
  const buckets = new Map<string, Bucket>();
  let lastWarn = -Infinity;

  function prune(at: number) {
    for (const [key, bucket] of buckets) {
      if (bucket.resetAt <= at) buckets.delete(key);
    }
  }

  function hitMemory(key: string, { limit, windowMs }: RateLimitOptions): RateLimitResult {
    const at = now();
    // Nettoyage paresseux plutôt qu'un setInterval au niveau du module
    // (une minuterie par import, gênante en serverless et en test).
    if (buckets.size > PRUNE_THRESHOLD) prune(at);
    let bucket = buckets.get(key);
    if (!bucket || bucket.resetAt <= at) {
      bucket = { count: 0, resetAt: at + windowMs };
      buckets.set(key, bucket);
    }
    bucket.count += 1;
    return toResult(bucket.count, limit, bucket.resetAt);
  }

  async function hitRedis(
    redisConfig: RedisConfig,
    key: string,
    { limit, windowMs }: RateLimitOptions
  ): Promise<RateLimitResult> {
    const redisKey = KEY_PREFIX + key;
    const res = await fetchWithTimeout(
      `${redisConfig.url}/pipeline`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${redisConfig.token}`,
          "Content-Type": "application/json",
        },
        // NX : n'arme l'expiration que si la clé n'en a pas — si un appel
        // précédent a incrémenté sans parvenir à poser le TTL (le pipeline
        // n'est pas atomique), le suivant le pose, au lieu de laisser un
        // compteur éternel qui bloquerait cette IP pour toujours.
        body: JSON.stringify([
          ["INCR", redisKey],
          ["PEXPIRE", redisKey, String(windowMs), "NX"],
          ["PTTL", redisKey],
        ]),
      },
      REDIS_TIMEOUT_MS
    );
    if (!res.ok) throw new Error(`Redis HTTP ${res.status}`);

    const data = (await res.json()) as Array<{ result?: unknown; error?: string }>;
    const count = Number(data?.[0]?.result);
    const pttl = Number(data?.[2]?.result);
    if (!Number.isFinite(count) || count < 1) throw new Error("réponse Redis invalide");

    const ttl = Number.isFinite(pttl) && pttl > 0 ? pttl : windowMs;
    return toResult(count, limit, now() + ttl);
  }

  async function rateLimit(key: string, options: RateLimitOptions): Promise<RateLimitResult> {
    if (redis) {
      try {
        return await hitRedis(redis, key, options);
      } catch (err) {
        const at = now();
        if (at - lastWarn > WARN_INTERVAL_MS) {
          lastWarn = at;
          console.warn(
            "Limiteur de débit partagé indisponible — repli sur la mémoire locale (limite par instance) :",
            err instanceof Error ? err.message : err
          );
        }
      }
    }
    return hitMemory(key, options);
  }

  return { rateLimit, _memorySize: () => buckets.size };
}

const redisUrl = process.env.UPSTASH_REDIS_REST_URL;
const redisToken = process.env.UPSTASH_REDIS_REST_TOKEN;

/** Vrai si un store partagé est configuré (sinon la limite est par instance). */
export const isSharedRateLimitConfigured = Boolean(redisUrl && redisToken);

const defaultLimiter = createRateLimiter({
  redis: redisUrl && redisToken ? { url: redisUrl, token: redisToken } : undefined,
});

export const rateLimit = defaultLimiter.rateLimit;

export function clientIp(req: Request): string {
  const forwarded = req.headers.get("x-forwarded-for");
  if (forwarded) return forwarded.split(",")[0].trim();
  return req.headers.get("x-real-ip") || "unknown";
}
