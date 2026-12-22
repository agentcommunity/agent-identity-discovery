import type { Metadata } from 'next';
import Link from 'next/link';
import { ArrowUpRight } from 'lucide-react';
import { SectionHeader } from '@/components/landing/section-header';
import { ModelMarketChecks } from './modelmarket-checks';

export const metadata: Metadata = {
  title: 'ModelMarket interop test',
  description: 'Verify live AID endpoint proofs and the ARD server card for ModelMarket.',
  alternates: { canonical: '/interop/modelmarket' },
};

export default function ModelMarketInteropPage() {
  return (
    <div className="container container-padding mx-auto py-10 sm:py-16">
      <div className="mx-auto max-w-4xl">
        <SectionHeader
          as="h1"
          title="ModelMarket interop test"
          lede="Verify AID endpoint proofs and compare ModelMarket’s MCP server card with the ARD catalog digest and AID endpoint."
          className="!mb-4"
        />
        <div className="flex flex-wrap gap-x-5 gap-y-2">
          <Link
            href="https://mailarchive.ietf.org/arch/msg/dawn/OIP8iMn_X-JSh_3ZgtBARvNl3eo/"
            className="inline-flex items-center gap-1 font-mono text-xs text-muted-foreground transition-colors hover:text-foreground"
          >
            IETF DAWN proposal
            <ArrowUpRight aria-hidden className="size-3" />
          </Link>
          <Link
            href="https://mailarchive.ietf.org/arch/msg/dawn/aDirdCx-wqEVap7zUtM1fUvC31Q/"
            className="inline-flex items-center gap-1 font-mono text-xs text-muted-foreground transition-colors hover:text-foreground"
          >
            ModelMarket’s reply
            <ArrowUpRight aria-hidden className="size-3" />
          </Link>
        </div>
        <ModelMarketChecks />
        <section aria-labelledby="run-locally" className="mt-10 space-y-3">
          <h2
            id="run-locally"
            className="font-mono text-xs uppercase tracking-[0.2em] text-muted-foreground"
          >
            Run locally
          </h2>
          <p className="text-sm text-muted-foreground">
            From a checkout with dependencies installed. The command prints the report as JSON and
            exits with status 1 if a check fails. The stale endpoint and digest cases use local
            fixtures in the{' '}
            <Link
              href="https://github.com/modelcontextprotocol/modelcontextprotocol/blob/main/seps/2127-mcp-server-cards.md"
              className="underline underline-offset-4 hover:text-foreground"
            >
              SEP-2127 server card format
            </Link>
            .
          </p>
          <pre className="overflow-auto rounded-lg border border-border bg-muted p-3 text-xs">
            {`pnpm -C packages/aid build
pnpm --silent -C packages/web interop:modelmarket`}
          </pre>
        </section>
      </div>
    </div>
  );
}
