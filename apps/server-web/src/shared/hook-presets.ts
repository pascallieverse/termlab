/**
 * Ready-made incoming webhooks: the templates and filter for a service, and where to paste
 * the URL there. A webhook keeps the id of the one it was made from (`preset`) so its
 * setup steps stay at hand next to the URL. No imports: Termlab's desktop app uses this
 * file too.
 */

export type SetupStep = { text: string; code?: string };

export type HookPreset = {
    id: string;
    label: string;
    /** One line in the picker. */
    desc: string;
    name: string;
    /** Blank: one fixed project. */
    projectTemplate: string;
    title: string;
    message: string;
    labelsTemplate?: string;
    filterTemplate?: string;
    filterValues?: string;
    setup: SetupStep[];
};

const GITHUB_HOOK: SetupStep = {
    text: 'On GitHub, open the repository (or the organization, for all its repositories) and go to Settings › Webhooks › Add webhook.',
};
const GITHUB_URL: SetupStep = {
    text: 'Payload URL: this webhook’s URL. Content type: application/json. Leave Secret empty: the URL is the secret.',
};

export const PRESETS: HookPreset[] = [
    {
        id: 'github-issue-label',
        label: 'GitHub: an issue gets a label',
        desc: 'Put the “termlab” label on an issue and an agent starts on it. Only people who can triage the repository can add labels.',
        name: 'Fix labelled GitHub issues',
        projectTemplate: '{{body.repository.name}}',
        title: '#{{body.issue.number}} {{body.issue.title}}',
        message:
            'GitHub issue #{{body.issue.number}} in {{body.repository.full_name}}: {{body.issue.title}}\n' +
            '{{body.issue.html_url}}\n\n' +
            '{{body.issue.body}}\n\n' +
            'Work on this issue in this project. When you are done, say what you changed and how you checked it.',
        labelsTemplate: '{{body.issue.labels}}',
        filterTemplate: '{{headers.x-github-event}}/{{body.action}}/{{body.label.name}}',
        filterValues: 'issues/labeled/termlab',
        setup: [
            GITHUB_HOOK,
            GITHUB_URL,
            { text: 'Which events: “Let me select individual events”, then tick Issues and untick Pushes.' },
            {
                text: 'Make a label called “termlab” in the repository. Putting it on an issue starts a session; other issue events are skipped.',
            },
        ],
    },
    {
        id: 'github-actions-failed',
        label: 'GitHub: an Actions run fails',
        desc: 'When a workflow run fails, an agent reads the failing steps and fixes the cause.',
        name: 'Fix failed GitHub Actions runs',
        projectTemplate: '{{body.repository.name}}',
        title: 'CI failed: {{body.workflow_run.name}} on {{body.workflow_run.head_branch}}',
        message:
            'The GitHub Actions workflow “{{body.workflow_run.name}}” failed in {{body.repository.full_name}} on branch ' +
            '{{body.workflow_run.head_branch}} (commit {{body.workflow_run.head_sha}}).\n' +
            '{{body.workflow_run.html_url}}\n\n' +
            'Find out why: `gh run view {{body.workflow_run.id}} --log-failed` shows the failing steps. Fix the cause on that ' +
            'branch, run the failing checks locally if you can, and say what you changed.',
        filterTemplate: '{{headers.x-github-event}}/{{body.action}}/{{body.workflow_run.conclusion}}',
        filterValues: 'workflow_run/completed/failure',
        setup: [
            GITHUB_HOOK,
            GITHUB_URL,
            { text: 'Which events: “Let me select individual events”, then tick Workflow runs and untick Pushes.' },
            { text: 'The agent uses the GitHub CLI (gh) on your computer to read the logs, so sign it in there.' },
        ],
    },
    {
        id: 'gitlab-pipeline-failed',
        label: 'GitLab: a pipeline fails',
        desc: 'When a pipeline fails, an agent finds the failing job and fixes the cause.',
        name: 'Fix failed GitLab pipelines',
        projectTemplate: '{{body.project.name}}',
        title: 'Pipeline failed on {{body.object_attributes.ref}}',
        message:
            'GitLab pipeline #{{body.object_attributes.id}} failed in {{body.project.path_with_namespace}} on ' +
            '{{body.object_attributes.ref}} (commit {{body.object_attributes.sha}}).\n' +
            '{{body.object_attributes.url}}\n\n' +
            'Find out which job failed and why (the GitLab CLI, glab, can show the job logs), fix the cause, and say what you changed.',
        filterTemplate: '{{headers.x-gitlab-event}}/{{body.object_attributes.status}}',
        filterValues: 'Pipeline Hook/failed',
        setup: [
            { text: 'On GitLab, open the project and go to Settings › Webhooks › Add new webhook.' },
            { text: 'URL: this webhook’s URL. Trigger: tick Pipeline events only. Save.' },
            { text: 'Pipelines that pass, or are still running, are skipped.' },
        ],
    },
    {
        id: 'ci-step',
        label: 'Any CI: a step that calls the URL',
        desc: 'A step in your pipeline (Jenkins, CircleCI, Buildkite, a cron job, …) posts what the agent should do.',
        name: 'From CI',
        projectTemplate: '{{body.project}}',
        title: '{{body.title}}',
        message: '{{body.message}}',
        setup: [
            { text: 'Store the URL as a secret in your CI, for example as TERMLAB_WEBHOOK_URL.' },
            {
                text: 'Add a step that runs when the build fails. "project" is a project’s name or folder name on the computer:',
                code:
                    'curl -fsS -X POST "$TERMLAB_WEBHOOK_URL" -H \'Content-Type: application/json\' \\\n' +
                    '  -d \'{"project": "my-app", "title": "Build failed", "message": "The build failed: <link to the log>. Find out why and fix it."}\'',
            },
        ],
    },
];

export function preset(id: string | null | undefined): HookPreset | undefined {
    return PRESETS.find((p) => p.id === id);
}
