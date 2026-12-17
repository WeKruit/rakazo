# Mobile reply quote source

Validate the type error on main before touching the consumer. The shared quote contract dropped the source length limit in 9ca2e67ab. Preserve the current quote behavior for long parents and keep the preview bound private. Test the [React Native selection path](https://reactnative.dev/docs/text#selectable) at the helper boundary with a long Markdown reply and a multi-block user reply.

1. Remove only the stale import, comment and source length check in apps/mobile/lib/message-presentation.ts.
2. Check the mobile helper against deriveMessageQuote on the same inputs before and after. Check the native package through the normal workspace type task. The device sheet still requires a native smoke test.
