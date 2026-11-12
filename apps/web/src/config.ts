export function gatewayConfig(env: Record<string, string | undefined>) {
  const scriptUrl = env.STRIPE_JS_URL || undefined;
  const urls = [scriptUrl, env.STRIPE_API_URL]
    .filter((url): url is string => !!url)
    .map((value) => {
      const url = new URL(value);
      if (url.protocol !== "https:" && url.protocol !== "http:")
        throw new Error("Gateway URLs must use HTTP or HTTPS");
      return url;
    });
  const origins = [...new Set(urls.map((url) => url.origin))].join(" ");
  const scriptOrigin = scriptUrl ? new URL(scriptUrl).origin : "";
  return {
    publicConfig: { stripeJsUrl: scriptUrl ?? null },
    csp: (styles = "'self'") =>
      `default-src 'self'; script-src 'self'${scriptOrigin ? ` ${scriptOrigin}` : ""}; style-src ${styles}; connect-src 'self' wss: ws:${origins ? ` ${origins}` : ""}; frame-src 'self'${origins ? ` ${origins}` : ""}; media-src 'self' blob:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`,
  };
}
