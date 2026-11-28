// T-TENANT-TOKEN (2026-11-28): these suites drive `withRlsContext` against a PrismaClient
// stand-in, not a database. The real resolver would either read TENANT_TOKENS (absent here)
// or, under NODE_ENV=test, open a database connection to mint a token, which a unit test has
// no business doing and which fails with a SASL error when no credentials are configured.
//
// A fixed token is the honest stand-in: the fake client never asks Postgres whether it is
// valid, and the suites that care about the org filter assert on the SQL the fetchers build.
import { setTenantTokenResolver } from '@shadhil/database';

setTenantTokenResolver(() => 'unit-test-tenant-token');
