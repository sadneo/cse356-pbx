import { redirect } from "next/navigation";
import { getAuth } from "@/lib/auth/guard";
import { getServerEnv } from "@/lib/env";
import { stripeBrowserConfig } from "@/lib/stripe/config";
import { getPrices } from "@/lib/v1/services/accounts";
import { RegisterForm } from "./register-form";

export const dynamic = "force-dynamic";

export default async function RegisterPage() {
  if (await getAuth()) redirect("/dashboard");
  if (!getServerEnv().ALLOW_REGISTRATION) redirect("/login");

  return (
    <>
      <h1 className="mb-4 text-lg font-semibold text-slate-900">Create your account</h1>
      <RegisterForm stripe={stripeBrowserConfig()} prices={await getPrices()} />
    </>
  );
}
