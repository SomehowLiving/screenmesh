/** Links shown under the two screens you see before you're in a workspace. */
export function SiteFooter() {
  return (
    <footer className="relative mt-6 flex flex-wrap justify-center gap-x-5 gap-y-2 text-xs text-muted-foreground [&_a:hover]:text-foreground [&_a]:underline [&_a]:underline-offset-4">
      <a href="https://github.com/SomehowLiving/screenmesh">Source on GitHub</a>
      <a href="https://github.com/SomehowLiving/screenmesh/blob/main/FAQ.md">Questions and privacy</a>
      <a href="https://www.somehowliving.tech">Made by Nidhi Prajapati</a>
    </footer>
  );
}
