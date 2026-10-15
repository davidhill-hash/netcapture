# Design documents

A design document describes a change that is too large to settle in one pull
request: a new kind of recorded data, an addition to the
[protocol](../protocol.md), or work spread over several releases. It says what
the change is and why, how it fits the existing components, what was
considered and rejected, and in what order the work would ship.

Design documents are proposals, not reference documentation. The other
documents in [docs/](../) describe what netcapture does in the latest release,
and the pull requests that implement a design update them as they land. Where
a design document and the reference documentation disagree about released
behaviour, the reference documentation is right.

## Status

Each document states its status at the top:

| Status | Meaning |
|---|---|
| Proposed | Open for comment. Nothing in it is implemented yet. |
| Accepted | The project intends to build it. Details can still change in the pull requests that implement it. |
| Implemented | Shipped. The document is kept as a record of the reasoning; the reference documentation describes the behaviour. |
| Withdrawn | Not going ahead. The document says why. |

## Commenting

Open an [issue](https://github.com/davidhill-hash/netcapture/issues), or
comment on the pull request that adds or changes the document. Comments on a
specific section are easiest to act on when they quote its number.

## Writing one

- Start with the status, the date, the releases it affects and how to comment,
  then a short summary of what it proposes and why.
- Say what is recorded, stored or changed precisely enough to implement and
  test, and keep protocol changes additive within version 1 (see
  [Protocol changes](../../CONTRIBUTING.md#protocol-changes)).
- List the alternatives that were considered and why they were rejected, the
  risks, and the decisions a reader may want to question.
- Split the work into steps that each ship and are tested on their own.
- Use neutral names in examples (`acme-shop`, `blog`, `example.com`,
  `example.test`).

## Documents

| Document | Status | Summary |
|---|---|---|
| [Page activity and full-site capture](page-activity-and-full-site.md) | Proposed | Recording presets and per-stream switches; page activity (actions, typed values with credential masking, outlines, value links, a timeline); full-site capture (store-once blobs, DOM snapshots, screenshots, background activity); WACZ export and project reports. Planned for 1.1.0 to 1.3.0. |
