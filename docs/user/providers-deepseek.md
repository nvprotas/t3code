# DeepSeek Harness

DeepSeek Harness runs on the machine hosting your T3 Code environment. Install [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) there and choose a release that supports `dsh --profile sdk`. The version tested with this fork is `0.3.0-rc.2`.

1. Open **Settings → Providers** on that environment and enable **DeepSeek Harness**. If the server cannot find `dsh` on its path, set **Binary path** to the full executable path.
2. Choose a sign-in method. **DeepSeek Account** uses the account you signed in to through DeepSeek Harness on the same host, under the user running T3 Code. For **API key**, paste your key into the provider's secret field.
3. Start a thread and choose **DeepSeek V4.1 Flash** or **DeepSeek V4 Pro**. Use **Reasoning** to select the effort for the next turn.

Account and API key sessions use separate storage by default. Keep the same sign-in method when continuing a conversation. To use multiple accounts, add an instance for each one and set its `DSH_HOME` environment variable to the corresponding Harness directory.

## Working in a thread

**Supervised** starts Harness in read-only mode. Tools can request one-time approval. **Auto-accept edits** allows workspace writes. **Full access** allows unrestricted local operations. In **Plan** mode, review the proposal in chat and choose whether to proceed or keep planning.

Tool activity and questions appear as the agent works. The SDK delivers assistant text in complete messages. **Stop** closes the Harness process for that thread, including pending questions. The next message resumes the native session from disk. Work already saved by Harness can remain in the session.

Use `/compact` to shorten context. Native conversation rollback, forks and steering an active reply are unavailable.
