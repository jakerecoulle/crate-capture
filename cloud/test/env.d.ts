declare namespace Cloudflare {
  interface Env {
    MAILBOX: DurableObjectNamespace<import('../src/mailbox').Mailbox>;
    DIRECTORY: DurableObjectNamespace<import('../src/directory').Directory>;
    ASSETS: Fetcher;
    ALLOWED_ORIGINS?: string;
    RELAY_MODE?: string;
    REPORTS_REPO?: string;
    GITHUB_REPORTS_TOKEN?: string;
    GITHUB_API?: string;
  }
}
