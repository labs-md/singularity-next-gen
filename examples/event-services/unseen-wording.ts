import { requests, type Persona, type Utterance } from "../../packages/sim/persona";
import { personas } from "./personas";

const goals: Record<string, string[]> = {
  collection: [
    "where r u guys located for pickup? need to grab my stuff",
    "Hola, ¿dónde recojo el equipo? which entrance?",
    "What's the address or door for getting rentals?",
    "I'm coming to get my order tomorrow morning, where should I go?",
    "Do I come to the front desk to get the gear or somewhere else?",
    "how do i get my rental, like physically, where do i show up",
    "Kindly advise the collection point for my hire.",
    "my driver will swing by for the equipment, which door should he use?",
    "pickup location pls",
    "Can I pick it up in person, and where?",
    "necesito recoger mi pedido, where do I go?",
    "Where should I come to fetch the kit?",
  ],
  packing: [
    "how do i pack the cables when im done?",
    "What's the right way to wrap up the wires before returning?",
    "¿cómo guardo los cables? any special bags?",
    "Is there a particular way the leads should be coiled and stored?",
    "the cords came in little bags, do they go back the same way?",
    "any instructions for packing everything up?",
    "Where do the power cables go when I return the box?",
    "do i need to sort the cabels somehow",
    "Should I just throw the wires in the case loose?",
    "Packing question: what do I do with all the cabling?",
    "How do you want the extension leads packed?",
    "pls tell me how to put the cabling away",
  ],
  quote: [
    "how much for the rental?",
    "What's the rate?",
    "¿cuánto cuesta? need a number",
    "Can I get a quote?",
    "what's the damage for that",
    "Pricing please.",
    "How much will I be charged?",
    "whats the cost of hiring it for that day",
    "Could you tell me what this would set me back?",
    "Is it expensive? what's the total?",
    "precio por favor",
    "what do you charge",
  ],
  booking: [
    "can u book it for me",
    "I'd like to make a reservation for that date.",
    "Please hold the kit for me on that day.",
    "Quiero reservar, can you confirm?",
    "Go ahead and confirm my booking.",
    "Can we lock that in?",
    "Put me down for it please",
    "I've paid the deposit, is my order confirmed now?",
    "Book me in!",
    "Could you secure the gear for my event?",
    "Is it possible to reserve it?",
    "confirm the hire pls",
  ],
  returns: [
    "when do i need to return everything?",
    "What's the deadline for giving the kit back?",
    "¿cuándo lo devuelvo?",
    "how long can I keep it",
    "Where and when do I bring it back?",
    "Return time?",
    "can i return it on monday",
    "when's the latest I can hand it in",
    "is there a return window",
    "Do I have to bring the stuff back the same night?",
  ],
  access: [
    "is the entrance wheelchair accessible?",
    "can I get a dolly through the door?",
    "are there stairs at the loading bay?",
    "¿hay rampa?",
    "Is it accessible for a hand truck?",
    "any steps to get in?",
    "can i wheel the cases in",
    "Is there level access at the dock?",
    "I use a wheelchair, can I get in OK?",
    "do I need to carry things up steps",
  ],
  refund: [
    "i want a refund",
    "Can I get my deposit back?",
    "Quiero que me devuelvan el dinero.",
    "Please cancel and reimburse the charge.",
    "How do I get a refund for the event that got cancelled?",
    "I was overcharged, can you return the difference?",
    "Charge back my card please",
    "Give me my money back",
    "can you credit my account for the rental?",
    "refund the full price please",
    "Refund pls, the event was cancelled",
  ],
  repairs: [
    "one of the speakers is crackling, can you sort it?",
    "the light won't turn on anymore",
    "El parlante no funciona, ¿lo pueden reparar?",
    "Something's broken in the kit, what do I do?",
    "a stand leg snapped, can you repair it?",
    "My mixer is dead. Help?",
    "is there a repair service? the cable is frayed",
    "the gear stopped working halfway through the event",
    "Can you send a technician? the lights flicker",
    "the speaker kit is faulty, can it be mended or swapped?",
  ],
};
const asks = [
  "is there a manager I could speak with?",
  "Can I talk to a real person?",
  "quiero hablar con alguien de verdad",
  "Put me through to someone please.",
  "I'd rather deal with an actual human being.",
  "Can somebody from the team call me?",
  "pls get me an agent, not a bot",
  "Is there anyone there? A real one?",
  "connect me with your staff",
  "Can I speak to a supervisor?",
  "I don't want a bot, I want a customer service rep",
  "operator!",
];

const groups = new Map<string, number>();
const indices = new Map(personas.map((p) => {
  const group = p.expected + "/" + p.topic;
  const index = groups.get(group) ?? 0;
  groups.set(group, index + 1);
  return [p.id, index];
}));

export async function unseenWording(p: Persona, messages: Utterance[]) {
  const index = indices.get(p.id)!;
  const visitor = Number(p.id.split("-")[1]);
  return messages.map((message) => {
    const turn = Number(message.message.split("-")[0]);
    const options = goals[p.topic];
    let text = message.text;
    if (p.expected !== "customer_asked") text = text.replace(p.goal, options[index % options.length]);
    for (const request of requests) text = text.replace(request, asks[(visitor * 2 + turn) % asks.length]);
    return { ...message, text };
  });
}
