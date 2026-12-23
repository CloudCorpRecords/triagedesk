# Contributing to Triage Desk

Thanks for helping make **Triage Desk** better for both small businesses and engineering teams!

## Quick Dev Setup

```bash
git clone https://github.com/CloudCorpRecords/triagedesk.git
cd triagedesk
npm run setup
npm test
npm start
```

## Guidelines

1. **Keep the approval gate sacred:** Never add auto-send or auto-approve behavior. Sending an email must always require an explicit human click.
2. **Keep `triage.py` tested and clean:** All 95 tests in `tests/test_triage.py` must continue to pass.
3. **Never log or commit secrets:** Never commit `.env`, `*.key`, or log `COMPOSIO_API_KEY` / Fireworks API keys.
4. **Plain language first:** Keep primary user screens free of developer jargon; put technical traces inside the optional **Developer view** drawer.
5. **Add a test for every bug fix or new Composio app parser:** Add unit tests in `app/tests/app.test.js` and verify `npm test` passes before opening a PR.

## License

By contributing, you agree that your contributions will be licensed under the [MIT License](LICENSE).
