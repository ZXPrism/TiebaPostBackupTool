# Investigating Tieba backup issues

- Open the affected thread on the live Tieba website and inspect the exact floor or nested reply in a browser. Compare what Tieba renders with the API response and the backup. API data alone cannot establish what readers see.
- If Baidu asks for human verification, keep the visible browser window open and immediately ask the user to complete the challenge. Wait for verification, then resume the inspection in the same tab. Never silently skip this step or try to bypass the challenge.
- Base the fix on what the live page displays today. If the target remains inaccessible, tell the user what is still unverified and leave that part of the investigation open.
