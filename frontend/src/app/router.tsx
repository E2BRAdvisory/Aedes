import { Suspense, lazy } from 'react';

import { useRoute } from './navigation';
import { ActiveRooms } from './routes/ActiveRooms'; // P5-T30
import { CustomizeRoom } from './routes/CustomizeRoom'; // P5-T30
import { IceTest } from './routes/IceTest';
import { Join } from './routes/Join';
import { Landing } from './routes/Landing';
import { Login } from './routes/Login';
import { NewCall } from './routes/NewCall';
import { NotFound } from './routes/NotFound';
import { WidgetView } from './routes/WidgetView'; // P5-T27
import { Privacy } from './routes/Privacy';
import { loadEmbedMaker } from './services';
import { About, Logged, Pending } from './routes/Shell';

// P5-T28: the maker and its snippet generator load on demand (a page few visitors open)
const Maker = lazy(async () => {
  const [page, snippet] = await Promise.all([import('./routes/Maker'), loadEmbedMaker()]);
  return { default: () => <page.Maker snippet={snippet} /> };
});

/** Renders the page of the current location. Anything the table does not know is the NotFound page. */
export function Router() {
  const route = useRoute();
  switch (route.name) {
    case 'landing':
      return <Landing />;
    case 'newcall':
      return <NewCall />;
    case 'join':
      return <Join pathRoomId={route.roomId} />;
    case 'login':
      return <Login />;
    case 'logged':
      return <Logged />;
    case 'privacy':
      return <Privacy />;
    case 'about':
      return <About />;
    case 'icetest':
      return <IceTest />;
    case 'widget': // P5-T27
      return <WidgetView />;
    case 'activeRooms':
      return <ActiveRooms />; // P5-T30
    case 'customizeRoom':
      return <CustomizeRoom />; // P5-T30
    case 'maker': // P5-T28
      return (
        <Suspense fallback={null}>
          <Maker />
        </Suspense>
      );
    case 'pending':
      return <Pending />;
    case 'notFound':
      return <NotFound />;
  }
}
