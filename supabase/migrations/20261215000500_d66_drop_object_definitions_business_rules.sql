-- D66 (Phase 11, PR 5b, question 3): object_definitions and business_rules
-- are dropped. No app code read or wrote them, they held no data the app
-- wrote, and 5a left them with no privileges. The framework's registry
-- (mdf_objects, mdf_fields) replaces the first; no general rules engine is
-- built in Phase 11 (question 14). Prisma's models go with `npm run db:sync`.

DROP TABLE public.business_rules;
DROP TABLE public.object_definitions;
