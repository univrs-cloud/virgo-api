import { EventEmitter } from 'events';

// Create a singleton EventEmitter instance for internal plugin communication
const eventEmitter = new EventEmitter();
eventEmitter.setMaxListeners(0);

export default eventEmitter;
