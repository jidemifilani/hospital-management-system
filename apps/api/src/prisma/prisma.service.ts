import { Injectable, OnModuleDestroy, OnModuleInit, Logger } from "@nestjs/common";
import { PrismaClient } from "@prisma/client";
import { loadKey } from "../common/crypto/field-cipher";
import {
  assertNotQueriedOnCiphertext,
  decryptResult,
  encryptData,
} from "../common/crypto/encrypted-fields";
import { currentOrganizationId, runUnscoped } from "../common/tenancy/tenant-context";
import {
  assertCreatedHere,
  confine,
  CrossOrganizationError,
  parentReferences,
} from "../common/tenancy/tenant-scope";

/** Actions whose result is one or more rows of `params.model`. */
const RETURNS_ROWS = new Set([
  "findUnique",
  "findUniqueOrThrow",
  "findFirst",
  "findFirstOrThrow",
  "findMany",
  "create",
  "update",
  "upsert",
  "delete",
]);

/** Actions carrying row data to be written. */
const WRITES_ROWS = new Set(["create", "createMany", "update", "updateMany", "upsert"]);

@Injectable()
export class PrismaService extends PrismaClient implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(PrismaService.name);
  private readonly encryptionKey: Buffer;

  constructor() {
    super({
      log: [
        { emit: "event", level: "query" },
        { emit: "event", level: "error" },
        { emit: "event", level: "warn" },
      ],
    });

    // Loaded here so a missing or malformed key stops the process at startup.
    // Deferring it would mean the API comes up, serves reads, and only fails
    // when the first patient is saved — by which point it is a live outage
    // rather than a failed deploy.
    this.encryptionKey = loadKey(process.env.FIELD_ENCRYPTION_KEY);

    this.installTenancy();
    this.installFieldEncryption();
  }

  /**
   * Confines every query to the hospital the request is signed in to.
   *
   * Here rather than in the services for the same reason as the encryption
   * below: a service is something a call site can forget to go through. Around
   * fifty lookups went by id alone, each of them harmless with one hospital in
   * the database and a leak with two.
   *
   * Nothing is confined outside a request — scheduled jobs and startup have no
   * hospital to be confined to. See tenant-context.ts.
   */
  private installTenancy() {
    this.$use(async (params, next) => {
      const organizationId = currentOrganizationId();

      if (organizationId && params.model) {
        const args = (params.args ?? {}) as Record<string, unknown>;

        assertCreatedHere(params.model, params.action, args, organizationId);
        for (const parent of parentReferences(params.model, params.action, args, organizationId)) {
          await this.assertNotElsewhere(parent.model, parent.id, parent.scope);
        }
        params.args = confine(params.model, params.action, args, organizationId);
      }

      try {
        return await next(params);
      } catch (error) {
        // The database refused a row pointing into another hospital. Reported
        // the way any unknown id is, rather than as a server fault.
        const refused = error instanceof Error && /tenant_guard:[^\r\n]*/.exec(error.message);
        if (refused) {
          this.logger.warn(refused[0]);
          throw new CrossOrganizationError(params.model ?? "Record");
        }
        throw error;
      }
    });
  }

  /**
   * Refuses a parent that exists in another hospital.
   *
   * One that does not exist at all is let through: it may have been created a
   * moment ago in a transaction this lookup cannot see into, and if it was not
   * the foreign key says so.
   */
  private async assertNotElsewhere(model: string, id: string, scope: object) {
    const delegate = (this as unknown as Record<string, { findFirst(args: object): Promise<unknown> }>)[
      model.charAt(0).toLowerCase() + model.slice(1)
    ]!;

    const elsewhere = await runUnscoped("is this parent in another hospital?", () =>
      delegate.findFirst({ where: { id, NOT: scope }, select: { id: true } }),
    );
    if (elsewhere) throw new CrossOrganizationError(model);
  }

  /**
   * Encryption sits in middleware rather than in the services that own each
   * table, because a service is something a future call site can forget to go
   * through. Everything Prisma runs passes here, including rows reached
   * through `include` from an unrelated module, so a column listed in
   * ENCRYPTED_FIELDS cannot be written in the clear by any route.
   *
   * `$use` is deprecated in favour of `$extends`, but an extension returns a
   * new client type and PrismaService is injected by its own class in around
   * forty providers. Middleware applies to this instance and leaves that alone.
   */
  private installFieldEncryption() {
    this.$use(async (params, next) => {
      assertNotQueriedOnCiphertext(params.model, params.args);

      if (params.args && WRITES_ROWS.has(params.action)) {
        if (params.action === "upsert") {
          encryptData(params.model, params.args.create, this.encryptionKey);
          encryptData(params.model, params.args.update, this.encryptionKey);
        } else {
          encryptData(params.model, params.args.data, this.encryptionKey);
        }
      }

      const result = await next(params);

      if (RETURNS_ROWS.has(params.action)) {
        decryptResult(params.model, result, this.encryptionKey);
      }
      return result;
    });
  }

  async onModuleInit() {
    await this.$connect();
    this.logger.log("Database connected");
  }

  async onModuleDestroy() {
    await this.$disconnect();
  }

  async cleanDatabase() {
    if (process.env.NODE_ENV === "production") {
      throw new Error("cleanDatabase is not allowed in production");
    }
    const tablenames = await this.$queryRaw<{ tablename: string }[]>`
      SELECT tablename FROM pg_tables WHERE schemaname='public'
    `;
    for (const { tablename } of tablenames) {
      if (tablename !== "_prisma_migrations") {
        await this.$executeRawUnsafe(`TRUNCATE TABLE "public"."${tablename}" CASCADE;`);
      }
    }
  }
}
