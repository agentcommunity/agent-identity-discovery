---
title: 'After Discovery'
description: 'A worked example of where AID stops, and where connection, approval, and action begin.'
icon: material/sign-direction
---

# After Discovery

AID tells a client where an agent is and which protocol it speaks. It does not say what the client is allowed to do there. This page walks through one example to show where AID stops and the application takes over.

This guide is informative. The formal rules are in the [Specification](../specification.md).

## Example: Booking a Trip

A user asks their assistant to book a train through `travel.example`.

| Step        | What happens                                                                                    | What it tells you                      | Who handles it                  |
| ----------- | ----------------------------------------------------------------------------------------------- | -------------------------------------- | ------------------------------- |
| 1. Discover | The assistant looks up `_agent.travel.example` and, if a key is published, checks the endpoint. | Where the agent is and how to reach it | AID                             |
| 2. Connect  | The assistant connects using the listed protocol and signs in if the service requires it.       | What the service lets this client do   | The protocol and its auth layer |
| 3. Approve  | The user sees the exact train, date, and price, and agrees to that booking.                     | What the user allowed                  | The application                 |
| 4. Act      | The assistant books the train and keeps the confirmation.                                       | What was requested and what came back  | The application and the service |

Passing one step does not complete the next. A verified endpoint is not a signed-in client, and a signed-in client does not have the user's approval to make this booking.

The endpoint check in step 1 is called PKA (Public Key for Agent). It shows that the endpoint holds the private key that matches the public key in the domain's record.

Approval can also come before the request. A user might allow any train under a set price, for example. The application still has to check that the booking fits what the user allowed.

## What to Keep from Discovery

Store the discovery result with the task, so that you can compare it later. This copy is for comparison only. Once the DNS TTL has expired, look up the domain again before you connect.

Keep:

- the domain that was queried
- the endpoint, protocol, and AID record version
- the PKA result, the key's [thumbprint](../specification.md#b2-derived-keyid) if a key was published, and whether the proof was [domain-bound](../Reference/identity_pka.md#domain-binding)
- the trust source: DNS or the `.well-known` fallback

AID does not define a format for this. Store it however your application stores its own state.

## If the Endpoint Changes

Suppose the user approves the booking, but a new lookup returns a different endpoint before the assistant acts. The assistant should:

1. **Apply its policy for changes.** The [enterprise policy modes](../specification.md#33-enterprise-policy-modes) cover removed or changed keys and version downgrades. They do not cover a change of endpoint alone, so the application decides whether to warn, stop, or continue.
2. **Check the new endpoint.** The earlier PKA result applied to the earlier endpoint. If the new record has a key, the client must verify it, and discovery fails if the proof fails. A valid proof does not show that the old and new endpoints have the same operator.
3. **Connect again.** Do not send credentials issued for the old endpoint to the new one. Follow the protocol's sign-in process for the new endpoint.
4. **Do not stretch the approval.** The user agreed to one train at one price. That does not vouch for the new endpoint. If the details differ, or your policy treats the new endpoint as a different service, ask again.

## What AID Does Not Prove

A successful lookup, even with PKA, does not show that:

- the endpoint agreed to act for that domain, unless the proof was [domain-bound](../Reference/identity_pka.md#domain-binding)
- the user approved an action
- an access token is valid
- the action was completed

See [What PKA Proves](../specification.md#31-what-pka-proves) for the exact claim.

## Next Steps

- [Core Concepts](concepts.md) — How discovery, protocols, and identity fit together
- [Identity & PKA](../Reference/identity_pka.md) — How endpoint proof works
- [Security Best Practices](../Reference/security.md) — Recommended client and provider settings
