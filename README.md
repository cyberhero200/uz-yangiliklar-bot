# Yangiliklar bot

Telegram bot that posts Uzbek and world news to channels that add it as an admin.

- `app.html`: Telegram Mini App (channel settings: language, hours between posts, articles per run, pause).
- `setup.html`: one-time page for saving the bot token. It opens only with the one-time link.
- `server/`: the Supabase Edge Function that runs the bot (code copy, deployed to Supabase).

No tokens or keys are stored in this repo.
