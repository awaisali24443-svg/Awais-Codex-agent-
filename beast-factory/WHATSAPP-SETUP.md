# WhatsApp Front Door — Setup (fix #4, 2026-12-26)

WAIS Studio ko WhatsApp se chalana: `status`, `quota`, `task code: …`,
`run code`, `madad`.

## Route 1 (pehla, Awais ka chuna hua): Personal Agent — Settings → Agents
WhatsApp ne late 2026 mein third-party **Personal Agents** launch kiye:
tum apne WhatsApp account par agent banate ho, WAIS Studio us agent ki API se
tumhare commands parhta aur jawab deta hai. Koi Meta app, koi alag
business number, koi webhook nahi chahiye.

### Awais ke steps (aik dafa, ~2 minute)
1. WhatsApp kholo → **Settings → Agents**. (Rollout limited countries
   mein hai, Pakistan rolling out hai — Agents na dikhe to WhatsApp
   update karke dobara dekho; phir bhi na ho to Route 2 hai.)
2. **Add agent** → naam **WAIS Studio** rakho.
3. Agent kholo → **View API key** → key copy karo.
4. WAIS Studio kholo → Settings → WhatsApp → **Agent API key paste**
   karo → Save. Key server par AES-256-GCM encrypted save hoti hai,
   sirf aakhri 4 digits (••••last4) dikhte hain. **Key chat/git mein
   kabhi mat bhejna.** (Chaho to host env (live: Railway Variables) `WHATSAPP_AGENT_API_KEY`
   mein bhi dal sakte ho — env wali key paste wali par bhaari hai.)
5. **Poll now** dabao, phir WhatsApp mein WAIS Studio agent ko `status`
   bhejo. Jawab aana hi live saboot hai.

### Kaise chalta hai
- WAIS Studio `POST /api/whatsapp/agent/poll` par aik long-poll cycle chalata
  hai (reported API: `api.whatsapp.com/agent/v1`, Bearer key,
  `GET /updates` ≤25s, `POST /messages` quoted reply, typing status).
  **Official public dev docs nahi hain** — ye shape do integrators ki
  reports se hai, tumhari asal key ke pehle live poll tak unverified.
- Background: parent Muse cron har minute poll endpoint call karega.
  Settings mein **Poll now** button hai (auto-poll toggle current UI mein nahi hai).
- Agent sirf tumhein (creator ko) message kar sakta hai, is liye
  allowlist nahi chahiye. Duplicate updates dobara nahi chalte.
- ⚠️ **Agent wali chat end-to-end encrypted NAHI hai.** Commands theek
  hain; passwords/secrets kabhi agent ko mat bhejna.
- Reported limits: send ≤12/min, fetch ≤15/min, text ≤4096, zyada se
  zyada 5 agents. Voice/photo/document par abhi imaandar jawab aata
  hai: sirf text commands.
- Key reject ho (401/403) to panel mein blocked state dikhega — Agents
  mein key **regenerate** karke dobara paste karo.

## Route 2 (saath rakha hai): Official Cloud API
### QR bridge kabhi nahi
Ye **WhatsApp Business Platform Cloud API** (Meta Graph API) par bana hai.
Unofficial QR/linked-device bridges (whatsapp-web.js, Baileys waghera)
**nahi banaye gaye**: wo WhatsApp terms ke khilaf hain aur number ka
permanent ban lag sakta hai. Apna asal personal number kabhi kisi
unofficial bridge par mat lagana.

## Awais ko kya dena hai (5 env values, host env mein — live: Railway Variables)
| Env name | Kya hai | Kahan se milega |
|---|---|---|
| `WHATSAPP_PHONE_NUMBER_ID` | Business number ki ID (number khud nahi) | Meta app → WhatsApp → API Setup |
| `WHATSAPP_TOKEN` | Permanent access token | System User token (neeche step 4) |
| `WHATSAPP_APP_SECRET` | App secret (webhook signature check) | Meta app → Settings → Basic |
| `WHATSAPP_VERIFY_TOKEN` | Tumhari apni chuni hui secret string | Khud banao, Meta webhook form mein wahi likho |
| `WHATSAPP_ALLOWED_NUMBERS` | Jin numbers se commands chalengi | Apna number country code ke saath, misal `92300XXXXXXX` (comma se zyada numbers) |

Values chat/git mein kabhi nahi — sirf host env mein (live deploy: Railway Variables; Vercel sirf optional alternative hai).
Optional: `WHATSAPP_GRAPH_VERSION` (default `v21.0`; Meta ki current
version setup ke waqt check kar lena).

## Meta side steps (aik dafa)
1. **developers.facebook.com** par login → **My Apps → Create App** →
   type **Business** → naam misal "WAIS Studio".
2. App mein **WhatsApp** product add karo. Meta aik **test number** deta
   hai — pehle usi par test karo, asal number baad mein.
3. **WhatsApp → API Setup**: wahan **Phone number ID** milega
   (`WHATSAPP_PHONE_NUMBER_ID`) aur aik temporary token (24 ghante wala —
   sirf test ke liye).
4. **Permanent token**: Business Settings → **System Users** → system user
   banao → app assign karo → **Generate token** with
   `whatsapp_business_messaging` + `whatsapp_business_management`
   permissions, expiry **Never**. Ye `WHATSAPP_TOKEN` hai.
5. **App secret**: App → Settings → Basic → App Secret → Show. Ye
   `WHATSAPP_APP_SECRET` hai.
6. **Webhook**: App → WhatsApp → Configuration → Webhook → Edit:
   - Callback URL: `https://<live-host>/api/whatsapp/webhook` (live host Railway hai — apni Railway service ka domain lagao)
   - Verify token: wahi jo `WHATSAPP_VERIFY_TOKEN` mein rakha
   - **Verify and save** (hamara server challenge wapas bhejta hai —
     env pehle host (Railway Variables) mein dal kar redeploy/restart kar lena, warna 503 aayega)
   - Webhook fields mein **`messages`** subscribe karo.
7. **Apna number test list mein** (test number use kar rahe ho to):
   API Setup → "To" field mein apna number add + verify karo. Test number
   sirf 5 verified numbers ko bhej sakta hai.
8. Railway → apni WAIS Studio service → Variables → upar wale 5 env
   dalo → **Redeploy/restart**. (Vercel par ho to wahan ke env mein.)
9. WhatsApp se business/test number par **`status`** bhejo. Jawab aana
   chahiye. Control room Settings → WhatsApp panel mein inbound/outbox
   log dikhega.

## Asal number lagana (test ke baad)
- Aik **alag number** business ke liye behtar hai (SIM/eSIM). Number
  WhatsApp Business Platform par register hote hi wo aam WhatsApp app par
  nahi chalega — apna roz wala personal number mat lagana.
- Meta business verification + display name approval lag sakta hai;
  messaging limit shuru mein kam hoti hai (tier system), quality rating
  theek rakho to barhti hai.

## Cost honesty
- Cloud API khud free hai; Meta **per-conversation** charge karta hai
  (24-ghante window). User ke message ke jawab wali **service
  conversations** par Meta ne free tier rakha hai (mahine ki pehli
  1,000 service conversations free — ye policy badalti rehti hai, setup
  ke waqt Meta pricing page par confirm kar lena).
- Hamara use halka hai: commands ke jawab + mission notifications, sab
  user-initiated window ke andar. Marketing/template messages hum bhejte
  hi nahi. Phir bhi: **koi payment method Meta par tab tak mat lagao jab
  tak test number par sab chal na jaye**, aur pricing confirm na kar lo.
- 24-ghante window ke bahir free-form text nahi jata — notification us
  waqt fail hogi aur outbox mein exact error likha aayega (fake "sent"
  kabhi nahi). Template messages is phase mein nahi banaye.

## Security jo pehle se lagi hai
- Webhook signature (HMAC app secret) check — ghalat signature = 401.
- **Allowlist**: sirf `WHATSAPP_ALLOWED_NUMBERS` wale numbers ke commands
  chalte hain. Khaali allowlist = koi nahi (default). Ajnabi ko sirf
  refusal milta hai, factory ka koi data nahi.
- Meta webhook retry par duplicate message id dobara nahi chalta.
- Token/secret kabhi UI, log ya chat mein nahi dikhte; numbers masked.
- Commands deterministic hain — model quota zero. Sirf `run` mission ki
  wahi 1 request leta hai jo Run-next button leta hai.

## Jo abhi nahi hai (honest limits)
- Live Meta test nahi hua — number/token ke baghair mumkin nahi. Pehla
  asal `status` message hi saboot hoga.
- Voice notes/images WhatsApp se nahi aate (sirf text commands); aisi
  messages ignore hoti hain, crash nahi.
- `run` lamba mission (Antigravity minutes) webhook request ke andar
  chalta hai; Meta retry kare to duplicate guard rokta hai, jawab
  outbox/Graph se phir bhi jata hai.
