import { headers } from 'next/headers';
import Link from 'next/link';

import { GuestAccountMenu } from '@/components/guest-account-menu';
import { GuestTopBar } from '@/components/guest-top-bar';
import { projectSlugFromPath } from '@/lib/server/project-path';
import { Button, Heading, TypographyP } from '@paalstack/react-ui';

// Force dynamic rendering - the wrapped Providers reads localStorage on
// mount (theme persistence) and Next 16's static prerender chokes on that.
export const dynamic = 'force-dynamic';

/**
 * The 404 page, which is also the only place a project-level miss can explain
 * itself.
 *
 * Why here: a project route that cannot resolve has to answer 404 from the org
 * layout, because that layout renders above `loading.tsx` and is the last place
 * where a status can still be set. By the time the project layout runs, the shell
 * has streamed and only a 200 body is possible. Throwing from the org layout means
 * Next renders the not-found boundary ABOVE it, which is this file, so the copy for
 * that case lives here and is chosen from the pathname. 2026-11-28.
 */
export default async function NotFound(): Promise<React.JSX.Element> {
  const pathname = (await headers()).get('x-pathname') ?? '';
  const isProjectPath = projectSlugFromPath(pathname) !== null;

  // The account menu is in the bar because this page has no sidebar and no app
  // header, and a signed-in visitor who mistypes a URL had no way to sign out.
  // GuestAccountMenu renders nothing for a guest, so the bar is unchanged.
  return (
    <div className="bg-background flex min-h-dvh flex-col">
      <GuestTopBar trailing={<GuestAccountMenu />} />
      <main className="text-ink container mx-auto flex max-w-3xl flex-1 flex-col items-center justify-center px-4 text-center">
        <Heading className="mb-2">
          {isProjectPath ? 'This project is not available to you' : 'Page not found'}
        </Heading>
        <TypographyP className="text-muted-foreground mb-2">
          {isProjectPath
            ? 'It is either not shared with your account, or it no longer exists. If you should have access, ask an admin to add you to this project.'
            : "The page you were looking for doesn't exist or has moved."}
        </TypographyP>
        <Link href="/">
          <Button>{isProjectPath ? 'Back to your workspace' : 'Go to home'}</Button>
        </Link>
      </main>
    </div>
  );
}
