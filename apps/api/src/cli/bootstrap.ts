import "reflect-metadata";
import { randomInt } from "node:crypto";
import * as bcrypt from "bcrypt";
import { Prisma } from "@prisma/client";
import { HMS_CONFIG } from "@hms/config";
import { PrismaService } from "../prisma/prisma.service";
import { ChartSeeder } from "../accounting/chart.seeder";

/**
 * Creates the first hospital and its first administrator.
 *
 *   node dist/cli/bootstrap.js
 *
 * A new deployment has to start somewhere. The seed cannot be it: its
 * passwords are published in the README, so it refuses to run in production.
 * And the admin screens cannot either, because nobody can sign in to them
 * until somebody exists. This is the way in, and it works exactly once — it
 * refuses to run against a database that already has a hospital in it.
 */

export interface BootstrapInput {
  hospitalName: string;
  email: string;
  firstName: string;
  lastName: string;
  password: string;
}

export class BootstrapRefused extends Error {}

const MIN_PASSWORD = 12;

// Nothing that can be misread when it is copied off a terminal by hand.
const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789";

/** Around a hundred bits, in groups somebody can read out. */
export function generatePassword(): string {
  const group = () =>
    Array.from({ length: 5 }, () => ALPHABET[randomInt(ALPHABET.length)]).join("");
  return [group(), group(), group(), group()].join("-");
}

export function readInput(env: NodeJS.ProcessEnv): { input: BootstrapInput; generated: boolean } {
  const value = (name: string) => env[name]?.trim() ?? "";
  const required = {
    BOOTSTRAP_HOSPITAL_NAME: value("BOOTSTRAP_HOSPITAL_NAME"),
    BOOTSTRAP_ADMIN_EMAIL: value("BOOTSTRAP_ADMIN_EMAIL"),
    BOOTSTRAP_ADMIN_FIRST_NAME: value("BOOTSTRAP_ADMIN_FIRST_NAME"),
    BOOTSTRAP_ADMIN_LAST_NAME: value("BOOTSTRAP_ADMIN_LAST_NAME"),
  };

  const missing = Object.entries(required)
    .filter(([, v]) => !v)
    .map(([name]) => name);
  if (missing.length) throw new BootstrapRefused(`Set ${missing.join(", ")} first.`);

  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(required.BOOTSTRAP_ADMIN_EMAIL)) {
    throw new BootstrapRefused("BOOTSTRAP_ADMIN_EMAIL is not an email address.");
  }

  // Not trimmed: a space at the end of a password is part of the password.
  const given = env.BOOTSTRAP_ADMIN_PASSWORD ?? "";
  if (given && given.length < MIN_PASSWORD) {
    throw new BootstrapRefused(
      `BOOTSTRAP_ADMIN_PASSWORD needs at least ${MIN_PASSWORD} characters. ` +
        `Leave it empty and one will be made up.`,
    );
  }

  return {
    input: {
      hospitalName: required.BOOTSTRAP_HOSPITAL_NAME,
      email: required.BOOTSTRAP_ADMIN_EMAIL,
      firstName: required.BOOTSTRAP_ADMIN_FIRST_NAME,
      lastName: required.BOOTSTRAP_ADMIN_LAST_NAME,
      password: given || generatePassword(),
    },
    generated: !given,
  };
}

const slugify = (name: string) =>
  name
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48) || "hospital";

export async function bootstrap(prisma: PrismaService, input: BootstrapInput) {
  const passwordHash = await bcrypt.hash(input.password, HMS_CONFIG.password.saltRounds);

  const organization = await prisma.$transaction(
    async (tx) => {
      // The whole safety of this command. Run by mistake against a live
      // database it must not add an administrator to somebody's hospital.
      if ((await tx.organization.count()) > 0 || (await tx.user.count()) > 0) {
        throw new BootstrapRefused(
          "This database already has a hospital in it. Nothing was changed. " +
            "Sign in as its administrator to add people.",
        );
      }

      const org = await tx.organization.create({
        data: {
          name: input.hospitalName,
          slug: slugify(input.hospitalName),
          departments: { create: { name: "Administration", code: "ADMIN" } },
        },
        select: { id: true, name: true, departments: { select: { id: true } } },
      });

      const user = await tx.user.create({
        data: {
          email: input.email,
          passwordHash,
          role: "SUPER_ADMIN",
          status: "ACTIVE",
          organizationId: org.id,
          memberships: { create: { organizationId: org.id, role: "SUPER_ADMIN" } },
        },
        select: { id: true },
      });

      await tx.staff.create({
        data: {
          employeeId: "ADMIN-0001",
          userId: user.id,
          firstName: input.firstName,
          lastName: input.lastName,
          phone: "",
          departmentId: org.departments[0]!.id,
          organizationId: org.id,
        },
      });

      return org;
    },
    // Two people running it at once would each see an empty database.
    { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
  );

  // Without accounts the first invoice cannot be posted.
  await new ChartSeeder(prisma).seed(organization.id);
  return organization;
}

async function main() {
  const { input, generated } = readInput(process.env);
  const prisma = new PrismaService();

  try {
    const organization = await bootstrap(prisma, input);

    console.log(`Created ${organization.name}.`);
    console.log(`Sign in as ${input.email}.`);
    if (generated) {
      console.log("");
      console.log(`  Password: ${input.password}`);
      console.log("");
      console.log("It is shown once and stored nowhere. Change it after signing in.");
    }
  } finally {
    await prisma.$disconnect();
  }
}

if (require.main === module) {
  main().catch((error: unknown) => {
    // A refusal is an answer, not a crash: no stack trace to read past.
    console.error(
      error instanceof BootstrapRefused ? error.message : error,
    );
    process.exitCode = 1;
  });
}
