import { useRoute } from './navigation';
import { IceTest } from './routes/IceTest';
import { Join } from './routes/Join';
import { Landing } from './routes/Landing';
import { Login } from './routes/Login';
import { NewCall } from './routes/NewCall';
import { NotFound } from './routes/NotFound';
import { WidgetView } from './routes/WidgetView'; // P5-T27
import { Privacy } from './routes/Privacy';
import { About, Logged, Pending } from './routes/Shell';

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
    case 'pending':
      return <Pending />;
    case 'notFound':
      return <NotFound />;
  }
}
