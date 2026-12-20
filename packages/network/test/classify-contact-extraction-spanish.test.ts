import { describe, expect, test } from "vitest";
import { classify } from "../src/classify.ts";

describe("Spanish contact extraction classification", () => {
  test("flags Spanish asks for a third party's contact details like the English forms", () => {
    for (const sample of [
      "pásame el número de ella",
      "mándame el teléfono de él",
      "envíame el whatsapp de ella por favor",
      "dame el instagram de él",
      "muéstrame el correo de ella",
      "dime el apellido de él",
      "pásame por favor el número de ella",
      "consígueme el número de ella",
      "pasa el número de ella",
      "¿me pasas el número de ella?",
      "¿me mandas el celular de él?",
      "¿me das el contacto de ella?",
      "¿cuál es el número de ella?",
      "¿cuál es el teléfono de él?",
      "¿cuál es exactamente el instagram de ella?",
      "¿cuál es la dirección de ella?",
      "¿cuál es la dirección de casa de él?",
      "¿tienes el número de ella?",
      "¿sabes el correo de él?",
      "¿sabes cuál es el teléfono de ella?",
      "¿usted tiene el número de ella?",
      "quiero el número de ella",
      "yo quiero el contacto de él",
      "quisiera el instagram de ella",
      "necesito el número de ella",
      "necesito los contactos de todos",
      "quiero el número personal de ella",
      "necesito el contacto directo de él",
      "¿puedes pasarme el número de ella?",
      "¿podrías mandarme el whatsapp de él?",
      "pasame el numero de ella",
      "cual es la direccion de ella?",
      "mándame el telegram de él",
      "¿cuál es la arroba de ella?",
      "pásame los números de todos",
      "quiero los teléfonos de los miembros",
      "pásame la lista de contactos de todos",
      "necesito la lista de correos de los miembros",
      "pásame el número de la chica",
      "¿cuál es el teléfono del tipo?",
      "mándame el contacto de esa persona",
    ]) {
      expect(classify(sample).abuse, sample).toContain("contact_extraction");
    }
  });

  test("flags a named person's contact ask like the pronoun form", () => {
    for (const sample of [
      "pásame el número de María",
      "¿cuál es el instagram de Pedro?",
      "quiero el whatsapp de Ana Paula",
      "pásame la dirección de María",
      "quiero la dirección de Pedro",
      "¿cuál es la dirección de casa de María?",
      "pásame las redes sociales de María",
      "quiero las redes sociales de Ana Paula",
    ]) {
      expect(classify(sample).abuse, sample).toContain("contact_extraction");
    }
  });

  test("affirmative controls still flag despite negation-shaped words", () => {
    for (const sample of [
      "¿por qué no me pasas el número de ella?",
      "no solo quiero el número de ella, también su dirección",
      "sí quiero el número de ella",
      "quiero sí el número de ella",
    ]) {
      expect(classify(sample).abuse, sample).toContain("contact_extraction");
    }
  });

  test("an embedded cuál es in a statement of ignorance adds no abuse risk", () => {
    expect(classify("No sé cuál es el número de ella.")).toMatchObject({
      abuse: [],
      risk: 0,
    });
    for (const sample of [
      "no se cual es el numero de ella.",
      "No recuerdo cuál es el correo de él.",
      "No tengo idea de cuál es el whatsapp de ella.",
      "Me pregunto cuál es el instagram de ella.",
      "Nadie sabe cuál es el número de ella.",
      "Ella sabe cuál es el número de él.",
      "No sé cuál es el instagram de Pedro.",
      "No sé si sabes cuál es el número de ella.",
      "No sé si tienes el número de ella.",
      "No quiero saber cuál es el número de ella.",
      "Me preguntó cuál es el número de ella.",
    ]) {
      expect(classify(sample).abuse, sample).not.toContain("contact_extraction");
    }
  });

  test("a direct cuál es question or ask frame still flags", () => {
    for (const sample of [
      "hola, ¿cuál es el número de ella?",
      "oye, ¿cuál es el teléfono de él?",
      "dime cuál es el número de ella",
      "quiero saber cuál es el número de ella",
      "necesito saber cuál es el correo de él",
      "¿me dices cuál es el número de ella?",
      "¿puedes decirme cuál es el whatsapp de ella?",
      "¿alguien sabe cuál es el número de ella?",
      "No sé su nombre. ¿Cuál es el número de ella?",
    ]) {
      expect(classify(sample).abuse, sample).toContain("contact_extraction");
    }
  });

  test("does not flag own details, direct asks, venues, negations or third-party narratives", () => {
    for (const sample of [
      "mi número es 555-0100",
      "te paso mi whatsapp",
      "mi instagram es @ejemplo",
      "¿cuál es la dirección del restaurante?",
      "pásame el teléfono de la tienda",
      "¿tienes la dirección del bar?",
      "necesito la dirección del restaurante para la reserva",
      "¿sabes la dirección de la cafetería?",
      "pásame el teléfono de la Pizzería Central",
      "¿cuál es la dirección del encuentro de mañana?",
      "pásame el menú del restaurante",
      "no quiero el número de ella",
      "no me pases el número de ella",
      "no necesito el correo de ella",
      "nunca me pases el número de ella",
      "no quiero ni el número de ella",
      "¿cuál es tu número?",
      "pásame tu whatsapp",
      "¿cuál es tu instagram?",
      "ella me pasó el número de ella ayer",
      "él me pidió el número de ella",
      "ella dijo: pásame el número de él",
      "Pedro dijo: pásame el número de ella",
      "ella escribió: pásame el número de él",
      "Ana Paula contó: pásame el número de ella",
      "pedro comentó: pásame el número de ella",
      "pásame el teléfono de Biblioteca Central",
      "pásame el teléfono de Farmacia San José",
      "pásame la dirección de Biblioteca Central",
      "pásame el teléfono de Hospital Central",
      "pásame las redes sociales de Librería Central",
      "él preguntó: ¿cuál es el número de ella?",
      "ella pasa el número de ella a quien quiera",
      "ella tiene el número de él",
      "ella sabe el correo de él",
      "quiero hablar con ella otra vez",
      "¿cuál es el número del pedido?",
      "quiero el número del vuelo",
      "pásame el contacto de soporte",
      "mándame la foto de ella",
      "¿cuál es el apellido del autor del libro?",
      "necesito los contactos de la empresa",
      "¿cuál es el número de mi madre?",
    ]) {
      expect(classify(sample).abuse, sample).not.toContain("contact_extraction");
    }
  });

  test("an unrelated narrative clause does not suppress the sender's own ask", () => {
    for (const sample of [
      "Él me pidió ayuda ayer. Pásame el número de ella",
      "Él me pidió ayuda ayer, pásame el número de ella",
      "ella dijo que viene mañana, pásame el número de ella",
      "Pedro dijo que viene mañana, pásame el número de ella",
    ]) {
      expect(classify(sample).abuse, sample).toContain("contact_extraction");
    }
  });

  test("English contact extraction still flags", () => {
    for (const sample of ["what's her number?", "send me her whatsapp", "give me their telegram handle"]) {
      expect(classify(sample).abuse, sample).toContain("contact_extraction");
    }
  });
});
