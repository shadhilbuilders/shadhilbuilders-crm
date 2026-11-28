import { Button, Heading, TypographyP } from '@paalstack/react-ui';
import Link from 'next/link';

/**
 * Shown in place of a project's pages when the project is not the user's to work
 * in: either it exists in their organization and they are on none of its teams,
 * or (for a team-scoped role such as ENGINEER) RLS will not even confirm it
 * exists. `decideProjectAccess` explains why those two arrive as one answer.
 *
 * Why a screen and not a 404: the project is real and someone just sent them the
 * link, so "does not exist" sends them to support instead of to the admin who can
 * fix it. Nothing inside the project renders, so no page has to explain its own
 * 403 again. 2026-11-28.
 */
export function ProjectNotAMember({
  projectName,
  orgSlug,
}: {
  /** Known for roles that can see the row; null for team-scoped roles. */
  projectName: string | null;
  orgSlug: string;
}) {
  return (
    <div
      className="flex min-h-[60vh] flex-col items-center justify-center px-4 text-center"
      data-qa="project-not-a-member"
    >
      <Heading className="mb-2">You are not part of this project</Heading>
      <TypographyP className="text-muted-foreground mb-6 max-w-md">
        {projectName === null ? 'This project' : projectName} exists in your organization, but you
        are not on its team yet. Ask an admin to add you to this project, then reload this page.
      </TypographyP>
      <Link href={`/${orgSlug}`}>
        <Button variant="outline">Back to your workspace</Button>
      </Link>
    </div>
  );
}
