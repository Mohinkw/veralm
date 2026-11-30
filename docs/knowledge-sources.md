# VeraLM Curated Knowledge Vault Sources

To keep VeraLM’s Knowledge Vault legally clean for commercial RAG, citations, and API licensing, only ingest **Public Domain**, **CC0**, **CC BY 4.0**, **CC BY-SA 4.0**, **Open Government Licence**, or permissive open-source documentation sources. Avoid `-NC` (non-commercial) licenses and copyrighted commercial blogs.

Always preserve the canonical source URL in `source_links` / `references_json` and record attribution/license metadata on imported records.

---

## 1. Technology (`technology`)
- **MDN Web Docs** (`developer.mozilla.org`) — `CC BY-SA 2.5` / `MIT` (web APIs, HTTP, JS, security, accessibility)
- **Kubernetes Docs** (`kubernetes.io/docs`) — `CC BY 4.0` (containers, orchestration, networking, workloads)
- **PostgreSQL Official Docs** (`postgresql.org/docs`) — PostgreSQL License (SQL, indexing, query planner, internals)
- **OWASP Cheat Sheet Series** (`cheatsheetseries.owasp.org`) — `CC BY-SA 4.0` (app security, auth, XSS/CSRF, secrets)
- **Cloudflare Developer Docs** (`developers.cloudflare.com`) — open GitHub docs (DNS, Workers, edge security)

## 2. Business (`business`)
- **U.S. Small Business Administration** (`sba.gov/business-guide`) — Public Domain (entity setup, operations, financing)
- **GOV.UK Business & Self-Employed** (`gov.uk/browse/business`) — Open Government Licence v3.0
- **OpenStax Business & Entrepreneurship** (`openstax.org/subjects/business`) — `CC BY 4.0` (strategy, accounting, management)

## 3. Education (`education`)
- **OpenStax Textbooks** (`openstax.org`) — `CC BY 4.0` (peer-reviewed textbooks across disciplines)
- **ERIC (U.S. Dept. of Education)** (`eric.ed.gov`) — Public Domain abstracts & gov reports (pedagogy, curriculum)
- **Wikibooks** (`en.wikibooks.org`) — `CC BY-SA 4.0` (structured study guides)

## 4. Personal Finance (`personal-finance`)
- **Consumer Financial Protection Bureau (CFPB)** (`consumerfinance.gov`) — Public Domain (mortgages, credit, debt, budgeting)
- **Investor.gov (U.S. SEC)** (`investor.gov`) — Public Domain (compounding, ETFs, retirement, fraud)
- **IRS Publications & Tax Topics** (`irs.gov/publications`) — Public Domain (tax rules, deductions, filing)

## 5. Health & Wellness (`health-wellness`)
- **PubMed Central Open Access Subset** (`pmc.ncbi.nlm.nih.gov/tools/openftlist/`) — `CC BY` / `CC0` filterable via NCBI API/FTP
- **MedlinePlus (NIH)** (`medlineplus.gov`) — Public Domain (conditions, lab tests, medications)
- **NIH Office of Dietary Supplements** (`ods.od.nih.gov`) — Public Domain (evidence-based nutrition & supplements)
- **CDC Health Guides** (`cdc.gov`) — Public Domain (preventive medicine, sleep, epidemiology)

## 6. Science (`science`)
- **PLOS Journals** (`journals.plos.org` — PLOS ONE, Biology, Climate) — `CC BY 4.0`
- **arXiv** (`arxiv.org` via OAI-PMH) — filter specifically for `CC BY 4.0` / `CC0` licensed preprints
- **NASA Science & Earth Observatory** (`science.nasa.gov`, `earthobservatory.nasa.gov`) — Public Domain
- **Nature Scientific Reports** (`nature.com/srep`) — `CC BY 4.0`

## 7. Engineering & Math (`engineering-math`)
- **NIST Engineering Statistics Handbook** (`itl.nist.gov/div898/handbook/`) — Public Domain
- **NIST Digital Library of Mathematical Functions** (`dlmf.nist.gov`) — Public Domain
- **OpenStax Calculus, Physics & Statistics** (`openstax.org`) — `CC BY 4.0`
- **ProofWiki** (`proofwiki.org`) — `CC BY-SA 3.0` (formal math theorems & proofs)

## 8. Law & Policy (`law-policy`)
- **EUR-Lex** (`eur-lex.europa.eu`) — EU open reuse / `CC BY 4.0` (GDPR, EU AI Act, Digital Services Act)
- **NIST AI RMF & Cybersecurity Docs** (`nist.gov`) — Public Domain (AI governance, compliance frameworks)
- **FTC Business Guidance** (`ftc.gov/business-guidance`) — Public Domain (privacy, advertising, consumer law)
- **U.S. Copyright Office Circulars** (`copyright.gov/circs/`) — Public Domain

## 9. History & Society (`history-society`)
- **Our World in Data** (`ourworldindata.org`) — `CC BY 4.0` (macroeconomics, demographics, global trends)
- **World Bank Open Knowledge Repository** (`openknowledge.worldbank.org`) — `CC BY 3.0 IGO` (macroeconomic & policy research)
- **Library of Congress** (`loc.gov`) — Public Domain (world & U.S. primary historical essays)
- **Wikipedia Featured & Good Articles** (`en.wikipedia.org`) — `CC BY-SA 4.0`

## 10. Arts & Design (`arts-design`)
- **U.S. Web Design System (USWDS)** (`designsystem.digital.gov`) — Public Domain (UI/UX, design tokens, accessibility)
- **GOV.UK Design System** (`design-system.service.gov.uk`) — Open Government Licence v3.0
- **Open Textbook Library (Arts & Humanities)** (`open.umn.edu/opentextbooks`) — filter by `CC BY 4.0`
- **Wikibooks Music Theory & Visual Arts** (`en.wikibooks.org`) — `CC BY-SA 4.0`

## 11. Food & Cooking (`food-cooking`)
- **USDA FoodData Central & FSIS** (`fdc.nal.usda.gov`, `fsis.usda.gov`) — Public Domain (nutrition chemistry, food safety temperatures)
- **FDA Food Science & Labeling** (`fda.gov/food`) — Public Domain
- **Wikibooks Cookbook** (`en.wikibooks.org/wiki/Cookbook`) — `CC BY-SA 4.0` (techniques, fermentation, recipes)

## 12. Travel (`travel`)
- **Wikivoyage** (`en.wikivoyage.org`) — `CC BY-SA 4.0` (structured city/country guides, transit, safety)
- **U.S. Dept. of State Travel Info** (`travel.state.gov`) — Public Domain (visas, entry requirements, advisories)
- **GOV.UK Foreign Travel Advice** (`gov.uk/foreign-travel-advice`) — Open Government Licence v3.0
- **CDC Yellow Book (Travelers' Health)** (`cdc.gov/yellowbook`) — Public Domain

## 13. Home & Lifestyle (`home-lifestyle`)
- **Energy.gov Energy Saver** (`energy.gov/energysaver`) — Public Domain (home insulation, HVAC, DIY efficiency)
- **EPA Sustainability & Indoor Air** (`epa.gov`) — Public Domain (water, air quality, recycling, composting)
- **CDC Parenting & Child Development** (`cdc.gov/ncbddd/childdevelopment/`) — Public Domain
- **National Center for Home Food Preservation** (`nchfp.uga.edu`) — Public Domain / USDA extension guides
