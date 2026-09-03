# Inline Images and Attachments Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Make inbound emails from Xiaoman render CID images in Cloud Mail and show downloadable file attachments reliably.

**Architecture:** Normalize MIME Content-ID and Content-Disposition values at ingestion. Replace only referenced CID images with stored R2 URLs, while retaining CID-bearing file attachments in the attachment list when their disposition is `attachment`. Add focused tests for Xiaoman-style CID values and attachment metadata.

**Tech Stack:** Cloudflare Workers, PostalMime, Drizzle/D1, R2, Vitest, Vue 3.

---

### Task 1: Normalize MIME attachment metadata

**Files:**
- Modify: `mail-worker/src/email/email.js`
- Test: `mail-worker/test/email/inbound-mime-assets.spec.js`

**Step 1: Write the failing test**

Create a MIME fixture with an HTML `<img src="cid:XMCID...">`, an inline image part with matching Content-ID, and a file attachment that also has a Content-ID but `Content-Disposition: attachment`. Assert that CID matching ignores angle brackets/case differences, the HTML is rewritten to the stored placeholder URL, and the file attachment remains type `ATT` with normalized disposition `attachment`.

**Step 2: Run the focused test**

Run: `npm test -- --run test/email/inbound-mime-assets.spec.js`

Expected: FAIL because the current ingestion path does not normalize the MIME metadata consistently.

**Step 3: Implement the minimal normalization**

Add shared normalization for Content-ID and Content-Disposition while building attachment rows. Use normalized Content-ID values for matching, preserve MIME disposition in the database field, and classify only referenced inline resources as `EMBED`.

**Step 4: Run the focused test**

Run: `npm test -- --run test/email/inbound-mime-assets.spec.js`

Expected: PASS.

**Step 5: Commit**

```bash
git add mail-worker/src/email/email.js mail-worker/test/email/inbound-mime-assets.spec.js
git commit -m "fix: normalize inbound cid images and attachment metadata"
```

### Task 2: Make attachment queries expose CID-bearing file attachments

**Files:**
- Modify: `mail-worker/src/service/att-service.js`
- Test: `mail-worker/test/service/att-service.spec.js`

**Step 1: Write the failing test**

Assert that an attachment row with `type=ATT`, `contentId` present, and `disposition=attachment` is returned, while an inline `EMBED` row is not returned in the downloadable attachment list.

**Step 2: Run the focused test**

Run: `npm test -- --run test/service/att-service.spec.js`

Expected: FAIL because the current query excludes every non-null Content-ID.

**Step 3: Implement the minimal query change**

Update attachment selection to include normal file attachments based on type/disposition, without exposing inline image resources as duplicate download cards.

**Step 4: Run the focused test**

Run: `npm test -- --run test/service/att-service.spec.js`

Expected: PASS.

**Step 5: Commit**

```bash
git add mail-worker/src/service/att-service.js mail-worker/test/service/att-service.spec.js
git commit -m "fix: list cid-bearing file attachments"
```

### Task 3: Verify, deploy, and perform a real inbound regression

**Files:**
- Modify: production Worker and Bridge deployment only after tests pass.

**Step 1: Run all Worker tests**

Run: `npm test -- --run` in `mail-worker`.

Expected: all tests pass.

**Step 2: Build the Vue client**

Run: `npm run build` in `mail-vue`.

Expected: build succeeds with warnings only.

**Step 3: Deploy the Worker**

Deploy the production Worker using the existing private production configuration.

**Step 4: Send and inspect a Xiaoman-style inbound message**

Use a harmless test message containing a CID image and a file attachment. Verify in Cloud Mail that the image URL is an R2 URL, the image renders, and the file appears with a download action.

**Step 5: Commit deployment notes**

Record the test result and deployment version in the project plan or release notes without recording credentials, tokens, or message contents.
