const storeIdOf = (peer) => {
	return (peer.storeId ?? peer.linkedBy ?? peer.id);
};

export {
	storeIdOf
};
