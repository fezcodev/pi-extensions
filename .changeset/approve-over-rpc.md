---
"@hank-warren/pi-auto-permissions": minor
---

In an RPC client such as T3 Code, an approval is now a `confirm` with the guardian's note and the whole command, so the client treats it as an approval that only a person can answer. Answers to `ask_user_question` no longer authorize a command there, because the client may let another agent give them.
