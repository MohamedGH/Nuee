# Sécurité — NUÉE

Résumé des protections en place et de ce qui reste à faire avant une mise
en production réelle avec de vrais paiements.

## En place

**Analytique (Google Analytics / Microsoft Clarity)**
- Désactivée par défaut — aucun script ne se charge sans
  `NEXT_PUBLIC_GA_MEASUREMENT_ID`/`NEXT_PUBLIC_CLARITY_ID` configurés.
- Même configurée, chargée uniquement après consentement explicite
  (bandeau cookies, choix mémorisé en `localStorage`) — jamais avant.
- L'event `purchase` envoyé depuis le webhook (Measurement Protocol) ne
  part que si un `client_id` a été capturé au moment du paiement — ce qui
  suppose que GA était chargé, donc que la personne avait consenti.
  Aucun envoi serveur si elle avait refusé ou si GA n'est pas configuré.
  `GA4_API_SECRET` reste strictement serveur, jamais `NEXT_PUBLIC_`.
- Signal navigateur "Global Privacy Control" ou "Do Not Track" détecté
  automatiquement (`lib/privacySignals.ts`) : refus appliqué sans même
  afficher le bandeau, non contournable par un clic ultérieur sur cet
  appareil.
- API Topics (`NEXT_PUBLIC_ENABLE_TOPICS`) : désactivée par défaut, gérée
  par le même bandeau de consentement — traite des centres d'intérêt
  dérivés de la navigation, soumis au même raisonnement RGPD que les
  cookies d'analyse malgré l'absence de cookie tiers.
- `/api/orders/by-session` (utilisé pour le suivi d'achat) ne renvoie ni
  email ni adresse, seulement les montants et le contenu de la commande.
- Domaines Google/Clarity ajoutés explicitement à `connect-src` dans la CSP
  (`middleware.ts`) ; les scripts eux-mêmes héritent de la confiance du
  nonce via `'strict-dynamic'`, déjà en place.

**Espace admin (`/admin`)**
- Mot de passe jamais stocké en clair : seul son hash bcrypt
  (`ADMIN_PASSWORD_HASH`, coût 12) est conservé, généré via
  `npm run admin:hash`.
- Session signée par HMAC-SHA256 (`ADMIN_SESSION_SECRET`), comparaison en
  temps constant (`timingSafeEqual`), expiration à 12h côté serveur — pas
  seulement côté cookie.
- Cookie `httpOnly`, `secure` en production, `SameSite=Strict` — inaccessible
  en JavaScript et jamais envoyé cross-site.
- Le vrai contrôle d'accès a lieu en runtime Node (`requireAdmin()` dans
  chaque layout de page, `isAdminRequest()` dans chaque route `/api/admin/*`)
  — le middleware ne fait qu'une redirection rapide basée sur la présence du
  cookie (impossible de vérifier une signature HMAC en runtime Edge sans
  Web Crypto), jamais la décision d'autorisation finale.
- Vérification d'origine (`isSameOrigin()`) sur toutes les routes de
  mutation admin, en plus du cookie `SameSite=Strict` — défense en
  profondeur contre le CSRF.
- Connexion limitée à 8 tentatives / 15 min par IP.

**Intégrité du paiement**
- Le prix envoyé à Stripe est toujours relu en base de données côté serveur
  (`app/api/checkout/route.ts`) — le client ne peut jamais influencer le
  montant facturé, même en modifiant les requêtes réseau.
- Le stock est vérifié avant la création de la session Stripe, puis
  décrémenté de façon conditionnelle (`stock >= quantité`) dans une
  transaction lors du webhook, ce qui évite un stock négatif en cas de
  commandes concurrentes sur la dernière unité.
- Le webhook Stripe **exige** une signature valide (`stripe-signature` +
  `STRIPE_WEBHOOK_SECRET`) — aucune commande ne peut être marquée "payée"
  sans preuve cryptographique venant de Stripe.
- Traitement idempotent du webhook : un même événement reçu plusieurs fois
  (Stripe retente en cas de timeout) ne décrémente le stock qu'une fois.

**Entrées utilisateur**
- Tous les corps de requête API sont validés avec Zod (`lib/validation.ts`)
  — types, formats, bornes de quantité — avant tout traitement.
- Les tailles sont restreintes à une énumération fixe (`XS`–`XL`), pas de
  chaîne libre.

**Abus / déni de service**
- Rate limiting par IP sur les 8 routes sensibles (checkout, connexion admin,
  avis, coupons, newsletter, suivi de commande…, `lib/rateLimit.ts`). En
  mémoire PAR INSTANCE par défaut : avec N instances la limite effective est
  N× celle déclarée. Configurer `UPSTASH_REDIS_REST_URL`/`_TOKEN` pour
  partager les compteurs ; si Redis est indisponible, repli sur la mémoire
  locale (limite par instance, jamais de blocage du trafic).

**Réseau / navigateur**
- Content-Security-Policy stricte basée sur un nonce généré par requête
  (`middleware.ts`) — bloque l'exécution de scripts injectés (XSS). En
  développement, `'unsafe-eval'` et `ws:` sont ajoutés uniquement parce que
  le rechargement à chaud (React Refresh) de Next.js en a besoin — ces
  deux exceptions disparaissent automatiquement en production
  (`NODE_ENV=production`), où la CSP reste stricte.
- En-têtes `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`,
  `Referrer-Policy`, `Permissions-Policy`, `Strict-Transport-Security`
  (`next.config.js`).
- Vérification de l'en-tête `Origin` sur `/api/checkout` en production —
  rejette les appels forgés depuis un autre domaine.

**Configuration**
- Variables d'environnement validées au démarrage avec Zod
  (`lib/env.ts`) — l'app refuse de démarrer en production si une clé
  Stripe ou le secret webhook sont absents ou mal formés.
- `.env*` exclu de Git (`.gitignore`).
- Les erreurs internes ne sont jamais renvoyées telles quelles au client
  (pas de stack trace, pas de message Prisma brut).

## À faire avant une vraie mise en production

- **HTTPS obligatoire** en amont (Vercel/Nginx) — HSTS ne protège que si le
  premier accès est déjà en HTTPS.
- **Base de données** : passer de SQLite à Postgres managé (connexions
  chiffrées, sauvegardes, accès réseau restreint).
- **Rate limiting distribué** si déploiement multi-instance : disponible
  (Upstash, voir README « Haute disponibilité »), à configurer.
- **Journalisation/alerting** des événements `survente détectée` et des
  webhooks rejetés (actuellement seulement `console.warn`/`console.error`).
- **Compte Stripe en mode live** avec clés restreintes (Restricted Keys)
  plutôt que la clé secrète complète, si seule la création de Checkout
  Sessions est nécessaire.
- **`/api/orders` (suivi de commande)** : révèle actuellement si une adresse
  email a passé commande (énumération possible), limité par le rate limit
  IP mais pas éliminé. Pour une vraie mise en production, remplacer par un
  lien magique envoyé par email plutôt qu'une recherche libre par adresse.
- **RGPD** : politique de confidentialité, base légale pour l'email
  collecté, durée de conservation des commandes.
- **Dépendances** : activer Dependabot/`npm audit` en CI ; la CSP et les
  en-têtes ci-dessus n'éliminent pas le besoin de mises à jour régulières.
