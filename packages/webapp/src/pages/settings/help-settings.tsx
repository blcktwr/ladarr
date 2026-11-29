import { Copy } from 'lucide-react';
import { Badge, Button, Field, List, Row, Section, Text } from 'nebula';
import { t } from '../../i18n/index.ts';
import { WithSettings } from './with-settings.tsx';

type Entry = { name: string; text: string };

// The parts of the journey of an item, each one with its events. The text tells what an event means, in simple words.
const groups: { title: string; text: string; events: Entry[] }[] = [
  {
    title: 'The title',
    text: 'A title is a movie or a series. These events tell how it came and what ladarr knows about it.',
    events: [
      { name: 'added', text: 'The title entered the library with its quality profile.' },
      { name: 'metadata', text: 'The title waits for its TMDB data, or the data changed.' },
      { name: 'file_missing', text: 'A scan did not find a file of the library.' },
    ],
  },
  {
    title: 'The search',
    text: 'A search asks the indexers for a release. A group of episodes makes one search.',
    events: [
      { name: 'search_started', text: 'A search started. The line tells its cause.' },
      { name: 'search', text: 'The indexers answered one query. The line shows the number of releases and the number that ladarr accepts.' },
      { name: 'release_rejected', text: 'ladarr rejected a release after it read the torrent.' },
      { name: 'release_chosen', text: 'ladarr selected one release from one indexer.' },
      { name: 'search_ended', text: 'The search found no release to take, or no search started. The line tells why and what comes next.' },
    ],
  },
  {
    title: 'The download',
    text: 'ladarr sends the selected release to the download client.',
    events: [
      { name: 'download_started', text: 'The download client has the torrent.' },
      { name: 'download_completed', text: 'The download is complete, and the import started.' },
    ],
  },
  {
    title: 'The import',
    text: 'The files of the download go to the library.',
    events: [
      { name: 'import_completed', text: 'The file is in the library.' },
    ],
  },
  {
    title: 'Waits, problems, and actions',
    text: 'These events can occur in each part.',
    events: [
      { name: 'waiting', text: 'A step waits. The line tells what it waits for.' },
      { name: 'retry', text: 'A step stopped, and ladarr tries it again.' },
      { name: 'blocked', text: 'The item stopped. The line tells the problem and what you must do.' },
      { name: 'user_action', text: 'You did an action on the item.' },
    ],
  },
];

// The browser gives navigator.clipboard only to a secure page, so plain HTTP uses the copy command.
// Returns false if the browser copied nothing.
export async function copy(value: string) {
  try {
    await navigator.clipboard.writeText(value);
    return true;
  } catch {
    const write = (event: ClipboardEvent) => {
      event.clipboardData?.setData('text/plain', value);
      event.preventDefault();
    };
    document.addEventListener('copy', write);
    try {
      return document.execCommand('copy');
    } finally {
      document.removeEventListener('copy', write);
    }
  }
}

export function Bridges() {
  return (
    <Section title={t('Proxy URLs')}>
      <WithSettings>
        {({ bridges }) => bridges.length > 0 && (
          <div className="grid grid-cols-[minmax(0,1fr)] gap-2 w-full">
            {bridges.map(({ name, port }) => {
              const url = `http://${location.hostname}:${port}`;
              return (
                <Field
                  key={name}
                  label={name}
                  width="full"
                  disabled
                  value={url}
                  action={
                    <Button variant="ghost" iconOnly aria-label={`${t('Copy')}: ${name}`} onClick={() => void copy(url)}>
                      <Copy />
                    </Button>
                  }
                />
              );
            })}
          </div>
        )}
      </WithSettings>
    </Section>
  );
}

export function Help() {
  return (
    <>
      <Section title={t('Items')}>
        <Text>{t('An item is one target: a movie, or one episode of a series. ladarr follows every item from the queue to the library.')}</Text>
        <Text>{t('Each line of the log shows the time, the event, and a message. The event is the action of the step. Click a line to show the fields of that step.')}</Text>
      </Section>
      {groups.map((group) => (
        <Section key={group.title} title={t(group.title)}>
          <Text variant="small">{t(group.text)}</Text>
          <List>
            {group.events.map((event) => (
              <Row key={event.name}>
                <Badge>{event.name}</Badge>
                <Text variant="small">{t(event.text)}</Text>
              </Row>
            ))}
          </List>
        </Section>
      ))}
    </>
  );
}
