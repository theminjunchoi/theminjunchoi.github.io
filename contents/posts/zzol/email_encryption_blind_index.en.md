---
title: "If emails are encrypted, how do you run WHERE email = ?: adding a blind index"
date: 2026-07-17 17:20:34
updated: 2026-08-12 21:07:10
publish: true
tags:
  - ZZOL
  - security
  - encryption
series: ZZOL Dev Log
---

Security breaches have been in the Korean news nonstop lately. SK Telecom leaked USIM data for 23.24 million people (April 2025), Lotte Card leaked card data for 2.97 million (August), and Coupang leaked 33.7 million records of personal data (November). Just last month, member data for about 19 million people was taken from TVING, a Korean streaming service. Reading the news, I went back and looked at ZZOL's database. When we added OAuth login, we had started storing emails in the `oauth_account` table **in plaintext**. If our DB were stolen like those, users' emails would go out exactly as they are. This post records how I encrypted the emails while keeping them searchable.

## Why encrypt now

Instead of just moving past the breach news, I took the incidents apart one by one. Three things stood out.

First, **plaintext storage turns a leak into a disaster.** The most shocking part of the SK Telecom incident, more than the size of the leak, was that 26.1 million USIM authentication keys had been stored **in plaintext, with no encryption**. The moment they were stolen, the data was usable as is. Even if the leak couldn't be fully prevented, the stolen data didn't have to be readable.

Second, **encryption still does its job after a breach.** Looking at what leaked in the TVING incident, names, dates of birth, and CI/DI (Korean identity verification values) went out in plaintext, but **for the fields that had been encrypted (the ID part of the email, refund account numbers, passwords), exposure of the original values was limited.** The same DB was breached, and whether a field was encrypted decided how much damage each field took. It is real-world evidence against the idea that "once you're breached, it's all over anyway."

Third, **access control can't be the only line of defense.** The person behind the Coupang incident wasn't an outside hacker. It was a former employee who had been responsible for managing security keys. Against someone who already had access, "just control access to the DB well" does nothing.

I checked where ZZOL stood. When we added OAuth login, we started storing the email from the provider in `oauth_account`. Our only line of defense was "don't let anyone get into the DB." Even without SQL injection, there are plenty of ways for a DB to leak: backup files, an accidentally exposed dump, or an insider, as Coupang showed. I set this goal.

> **Even if the entire DB leaks, the original emails must not be exposed.**

## The problem: encryption breaks lookups

Encryption itself isn't hard. You encrypt with AES-256-GCM and store the result. The trouble comes after that.

In ZZOL, the email column has two requirements.

First, **the original must be recoverable.** We need to see the email when handling support requests in the admin, and we will need the original to send emails later. We can't just run it through a one-way hash like a password.

Second, **equality lookups must work.** Every OAuth login runs `WHERE email = ?` to check whether an account with this email already exists. It is the core query on the login path.

AES-GCM, however, draws a new value called an IV (Initialization Vector) every time it encrypts and mixes it in. Put simply, an IV is a random starting value that makes the same plaintext produce a different ciphertext each time. So **if you encrypt the same email twice, you get a different ciphertext each time.** This is the correct behavior cryptographically. If the same plaintext always became the same ciphertext, someone looking only at the ciphertext could tell that "these two rows have the same email," and that pattern would leak.

The more correctly you encrypt, the less you can look anything up. Solving that was the heart of this work.

```mermaid
flowchart LR
    A["user@zzol.site"] -->|"encrypt (random IV ①)"| B["k9Dz...Qw=="]
    A -->|"encrypt (random IV ②)"| C["Pm2X...7g=="]
    B -.->|"same plaintext, but"| D["different ciphertext<br/>WHERE email = ? impossible"]
    C -.-> D
```

## Comparing the options

**Option 1: fix the IV and encrypt deterministically.** With a fixed IV, the same plaintext always becomes the same ciphertext, so equality lookups work. But reusing an IV in GCM is a well-known worst-case anti-pattern. If you encrypt several plaintexts with the same key and the same IV, the keystream used internally repeats exactly. Then just laying two ciphertexts over each other reveals the relationship between the plaintexts, and the integrity check that is supposed to stop tampering stops working too. It defeats the purpose of encrypting at all, so I ruled it out.

**Option 2: read everything and decrypt and match in the application.** This means loading every account and decrypting them one by one to compare. With N accounts, a single login costs N decryptions, and the index is useless. Login is one of the most frequent paths in the service, and I couldn't put that cost on it, so I ruled it out.

**Option 3: encrypt with a DB function (`AES_ENCRYPT`).** This uses MySQL's built-in function. The encryption key ends up directly in the query string, which means it can show up anywhere: the slow query log, `processlist`, the APM. We were encrypting to prepare for a leak, and a setup where the key leaks into logs gets things backwards, so I ruled it out.

**Option 4: split the job between reversible encryption and a blind index.** This is the one I went with.

The key idea is to **split two responsibilities, "keeping the original" and "equality lookup," across two columns.**

| Column | Value | Method | Responsibility |
|---|---|---|---|
| `email` | Ciphertext (different every time) | AES-256-GCM + random IV | Keeps the original, decrypted when needed |
| `email_hash` | Deterministic hash (always the same) | HMAC-SHA256 | `WHERE email_hash = ?` equality lookup |

The same email always gives the same hash, so lookups go through `email_hash`, and `email` is decrypted only when the original is needed. This deterministic hash column used for searching is called a **blind index**.

This approach isn't free either. I accepted three downsides.

First, **the equality pattern is still exposed.** The same email always gives the same hash, so an attacker who gets the DB can still tell that "these two rows have the same email." One of the reasons I ruled out option 1 is still present in the option I chose. The difference is what comes after. With option 1, the ciphertext itself breaks down on top of the pattern leaking, while with a blind index the original can't be recovered without the key. As long as `WHERE email = ?` is a requirement, I decided that leaking equality was the minimum cost we couldn't avoid.

Second, **only equality lookups work.** A hash loses the shape of the original completely, so partial matching with `LIKE` and sorting are impossible. Right now the only email lookup is "is there an account registered with this email," so I could live with that.

Third, **there is more to manage.** Two columns and two keys. If only one of `email` and `email_hash` is filled in, the lookup contract breaks, so the two columns also have to be kept consistent.

Even with all those costs added up, I thought this was the only structure that met both requirements (recovering the original, equality lookup) and still held up in a leak.

### Why HMAC and not plain SHA-256

When building the blind index, my first thought was "can't I just hash it with SHA-256?" But email is low-entropy data, and if you just hash it, the original can effectively be worked back out, so that doesn't work.

Unlike passwords, emails have a predictable format, and leaked email lists are everywhere. If an attacker steals the DB and `email_hash` is unsalted SHA-256, they can hash every candidate email on their list and compare. That dictionary attack effectively recovers the originals. It is hashed, but it might as well not be.

HMAC-SHA256 uses a **secret key**. Without the key, an attacker can't compute hashes even with a list of candidate emails, so the dictionary attack is blocked. Even if the DB leaks, `email_hash` is a meaningless string unless the HMAC key leaks along with it. For that reason, I **split the encryption key and the HMAC key into two separate environment variables.** If one key leaks, the other is still safe.

## Implementation

Here is the overall flow. On save, one email splits into two branches, a ciphertext and a hash.

```mermaid
flowchart LR
    P["user@zzol.site"] --> E["EmailEncryptor<br/>AES-256-GCM + random IV"]
    P --> H["EmailBlindIndexHasher<br/>normalize → HMAC-SHA256"]
    E --> C1[("email<br/>k9Dz...Qw==")]
    H --> C2[("email_hash<br/>3fa8...c21b")]
```

On lookup, the incoming email is hashed the same way and found by `email_hash`.

```mermaid
flowchart LR
    Q["user@zzol.site"] --> H2["same HMAC hash"] --> W["WHERE email_hash = ?<br/>(index scan)"] --> R["decrypt the found row's email<br/>only when needed"]
```

### The encryptor: store the IV in the same value

```java
public String encrypt(String plaintext) {
    final byte[] iv = new byte[12];
    secureRandom.nextBytes(iv);                       // new IV every time

    final Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
    cipher.init(Cipher.ENCRYPT_MODE, secretKey, new GCMParameterSpec(128, iv));
    final byte[] cipherText = cipher.doFinal(plaintext.getBytes(UTF_8));

    // Base64( IV (12 bytes) || ciphertext + GCM tag )
    return Base64.getEncoder().encodeToString(concat(iv, cipherText));
}
```

The IV isn't a secret. All that matters is never reusing the same IV, so it is prepended to the ciphertext and stored with it. On decryption, the first 12 bytes are taken off and used as the IV. GCM also attaches a value that verifies the data hasn't been tampered with (the authentication tag) to the ciphertext, so if even one bit of the ciphertext changes, decryption fails outright. Besides protecting against leaks, it also catches tampering.

### The blind index: normalize first

```java
public String hash(String email) {
    final String normalized = email.trim().toLowerCase(Locale.ROOT);  // normalize first

    final Mac mac = Mac.getInstance("HmacSHA256");
    mac.init(hmacKey);
    return HexFormat.of().formatHex(mac.doFinal(normalized.getBytes(UTF_8)));
}
```

The email always goes through `trim().toLowerCase()` normalization before hashing. `User@zzol.site` and `user@zzol.site` are the same email, but hashed without normalization they give different hashes, and we fail to find the "already registered account." A deterministic hash isn't complete until the input is normalized as well.

### The JPA converter: domain code doesn't know

I didn't want encryption and decryption scattered all over the service code. With JPA's `AttributeConverter`, a single field declaration on the entity makes encryption on save and decryption on read happen transparently.

```java
@Convert(converter = EmailEncryptConverter.class)
@Column(length = 512)                 // widened to fit the Base64 ciphertext
private String email;

@Column(name = "email_hash", length = 64)
private String emailHash;             // set to hasher.hash(email) on save
```

The domain and service layers don't even know the email is encrypted. Only the lookup path changed, to `findByEmailHash(hasher.hash(email))`.

I made the `email_hash` index **non-unique**. If the same person signs up through both Kakao and Naver (two Korean login providers) with the same email, it's normal for two rows with different providers to have the same hash.

## Problems I ran into while building it

### 1. Existing users can't log in the moment we deploy

What happens if we deploy with the converter applied? Newly saved emails go in as ciphertext. But as soon as JPA reads **a row that was stored earlier in plaintext**, the converter treats the plaintext as ciphertext, tries to decrypt it, and fails. Every existing user would be unable to log in.

We needed a backfill that converts all the existing plaintext data at deploy time. Here I made use of the fact that Flyway runs **before the app starts**. The migration turns every plaintext row into ciphertext plus hash before the app comes up, so there is never a window where "the converter is in place but the data is still plaintext."

The catch is that AES and HMAC can't be done in SQL. So I wrote it as a **Java migration** (`BaseJavaMigration`) instead of a SQL migration.

```java
public class V34__backfill_oauth_email extends BaseJavaMigration {

    // only handles rows where email_hash IS NULL -> safe to rerun (idempotent)
    private static final String SELECT_PLAINTEXT =
            "SELECT id, email FROM oauth_account WHERE email_hash IS NULL AND email IS NOT NULL";

    @Override
    public void migrate(Context context) throws Exception {
        // read the keys from the same environment variables as the app, then backfill encryption + hash
    }
}
```

It only handles rows where `email_hash IS NULL`, so it is safe even if the migration is cut off partway and rerun. Backfill migrations should be idempotent by default.

### 2. I thought there was validation, but it was being bypassed

I had put a `@Size(min = 32)` check on the key properties to stop the service from starting with a short key. But while writing the backfill migration, I realized something: **`@Size` validation only runs when Spring binds the properties.** The migration reads the environment variables directly and builds its objects outside the Spring context, so the validation is silently skipped.

The worst case goes like this. If we deploy with an 8-character key accidentally set in the environment variable, the migration backfills every email with that weak key. The app then fails `@Size` validation at startup and doesn't come up, but **the data has already been encrypted with the weak key.** So I made the migration check the key length itself and fail before the backfill if the key is weak. Validation that a framework gives you only applies inside the framework's own execution path. When you use the same code outside that boundary, you have to handle validation yourself.

## Summary

|  | Before | After |
|---|---|---|
| Storage | Plaintext | AES-256-GCM ciphertext (a different IV each time) |
| Lookup | `WHERE email = ?` | `WHERE email_hash = ?` (HMAC blind index) |
| If the DB leaks | Original emails exposed | Without the keys, both ciphertext and hash are meaningless |
| Existing data | - | Idempotent backfill with a Flyway Java migration |

## Thoughts

Choosing the encryption algorithms didn't take long. AES-256-GCM and HMAC-SHA256 are proven standards, and there isn't much of a choice to make. The actual work came after that: **adding encryption to a system that was already running.** How to convert the existing plaintext data, whether login would break during the conversion, where to stop a weak key: questions like these took up most of the time. The main part of the job was the migration and the edge cases.

All three incidents pointed the same way. Coupang showed that access control alone isn't enough, SKT showed that plaintext storage turns a leak into a disaster, and TVING showed that encryption still works after a breach. Encryption is a second line of defense that keeps data unreadable after someone has already gotten in. It is the same intent as tokenizing emails before passing them to the LLM in [[zzolbot]]: whether personal data is being stored or sent outside, the original value shouldn't cross the boundary.

What's left is key rotation. With the current structure, a leaked key means re-encrypting everything. As a next step, I'm looking at prefixing the ciphertext with a key version so old and new keys can coexist and rotation can happen gradually.

## References

- [A full roundup of data breaches in Korea in 2025 - NordVPN (Korean)](https://nordvpn.com/ko/blog/data-breach-incidents-2025/) - SKT 23.24 million people and plaintext authentication keys, Lotte Card 2.97 million people
- [Korea's cybersecurity in 2025, a year-end review - DailySecu (Korean)](https://www.dailysecu.com/news/articleView.html?idxno=203952)
- [Coupang large-scale personal data leak - Namuwiki (Korean)](https://namu.wiki/w/%EC%BF%A0%ED%8C%A1%20%EA%B0%9C%EC%9D%B8%EC%A0%95%EB%B3%B4%20%EB%8C%80%EA%B7%9C%EB%AA%A8%20%EC%9C%A0%EC%B6%9C%20%EC%82%AC%EA%B1%B4)
- [TVING personal data leak - Namuwiki (Korean)](https://namu.wiki/w/TVING%20%EA%B0%9C%EC%9D%B8%EC%A0%95%EB%B3%B4%20%EC%9C%A0%EC%B6%9C%20%EC%82%AC%EA%B1%B4) - whether each leaked field was encrypted
- [TVING data leak, from how to check to how to respond - Diarypoint (Korean)](https://www.diarypoint.com/news/articleView.html?idxno=4394)
