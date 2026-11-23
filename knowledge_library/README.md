# AML Knowledge Library

Part 1 of the Team 23 AML system: a single-page React GUI that catalogs the domain knowledge behind the detection model. Investigators, modellers and compliance reviewers use it to trace each model feature to the red flag it measures and the regulation behind it.

| Tab | Contents |
|---|---|
| **Typologies** | 7 money-laundering typologies (e.g. *Pass-Through / Shell Entity*, *Structuring*), each with its ML stage, severity, customer types, indicators, model features and sources |
| **Indicators** | 17 red-flag indicators (`IND-01` … `IND-17`), each with a detection rule, threshold, the model feature that operationalises it, and citations |
| **Feature Map** | 22 engineered model features traced to the indicators they measure |
| **Sources** | 15 regulatory and academic sources (FINTRAC, FATF, FinCEN, PCMLTFA, peer-reviewed papers) |
| **README** | In-app methodology, user manual and design assumptions |

All content lives as plain JS constants (`SOURCES`, `TYPOLOGIES`, `INDICATORS`, `FEATURE_MAP`) at the top of [`src/aml_dashboard.jsx`](src/aml_dashboard.jsx).

## Run it

```bash
npm ci
npm start            # dev server on http://localhost:3000
npm test             # smoke test
npm run build        # production build in build/
```

